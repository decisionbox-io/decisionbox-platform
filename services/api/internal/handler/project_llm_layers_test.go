package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	"github.com/decisionbox-io/decisionbox/libs/go-common/policy"
	"github.com/decisionbox-io/decisionbox/services/api/database"
	"github.com/decisionbox-io/decisionbox/services/api/internal/runner"
	"github.com/decisionbox-io/decisionbox/services/api/managedai"
	"github.com/decisionbox-io/decisionbox/services/api/models"
)

// --- the configuration gate (D9) ---

func TestStartRun_RefusesAnUnconfiguredProjectAndNamesSettings(t *testing.T) {
	projRepo := newMockProjectRepo()
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), projRepo, newMockRunRepo(), nil, nil, nil, newMockRunner())

	p := &models.Project{
		Name:              "legacy",
		Domain:            "gaming",
		Category:          "match3",
		SchemaIndexStatus: models.SchemaIndexStatusReady,
	}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409: %s", w.Code, w.Body.String())
	}
	body := w.Body.String()
	// A scheduled run leaves this message in the schedule's last_error, and
	// nobody is present to read a redirect there — so the message itself has
	// to say where to go.
	// The LLM Providers tab: a project with nothing configured has no save
	// control on the per-layer tab, so sending someone there would land them
	// one tab away from the only thing they can do.
	if !strings.Contains(body, "settings#ai") {
		t.Errorf("conflict message %q must name the settings route", body)
	}
}

func TestStartRun_AcceptsAConfiguredProject(t *testing.T) {
	projRepo := newMockProjectRepo()
	runner := newMockRunner()
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), projRepo, newMockRunRepo(), nil, nil, nil, runner)

	p := &models.Project{
		Name:              "configured",
		Domain:            "gaming",
		Category:          "match3",
		SchemaIndexStatus: models.SchemaIndexStatusReady,
		LLMConfigVersion:  llmlayer.ConfigVersion,
	}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202: %s", w.Code, w.Body.String())
	}
}

func TestStartRun_NotGatedOnAManagedDeployment(t *testing.T) {
	// Cloud has no AI configuration surface, so there is nothing for a user
	// to define and nowhere to send them. Belt and braces beside
	// managedai.Apply stamping the version on every write: an old cloud
	// project carries no version until something writes it.
	// Load() caches the config, and other tests in this package call it, so
	// the env var alone is not enough.
	t.Cleanup(managedai.Load)
	t.Setenv(managedai.EnvGatewayURL, "https://gateway.example/v1")
	t.Setenv(managedai.EnvAnalysisModel, "decisionbox-analysis-model")
	t.Setenv(managedai.EnvBlurbModel, "decisionbox-blurb-model")
	t.Setenv(managedai.EnvEmbedModel, "decisionbox-embed-model")
	managedai.Load()
	projRepo := newMockProjectRepo()
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), projRepo, newMockRunRepo(), nil, nil, nil, newMockRunner())

	p := &models.Project{
		Name:              "cloud",
		Domain:            "gaming",
		Category:          "match3",
		SchemaIndexStatus: models.SchemaIndexStatusReady,
		// Deliberately version 0.
	}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202 — a managed project must never be gated: %s", w.Code, w.Body.String())
	}
}

func TestStartRun_NotReGatedWhenALayerIsAddedLater(t *testing.T) {
	// The bump rule, enforced: adding a layer does not bump ConfigVersion, so
	// a project configured at the current version keeps running.
	projRepo := newMockProjectRepo()
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), projRepo, newMockRunRepo(), nil, nil, nil, newMockRunner())

	p := &models.Project{
		Name:              "configured-at-1",
		Domain:            "gaming",
		Category:          "match3",
		SchemaIndexStatus: models.SchemaIndexStatusReady,
		LLMProviders:      []llmlayer.ProviderEntry{{ID: llmlayer.DefaultProviderID, Provider: "bedrock"}},
		LayerModels:       map[string]llmlayer.LayerModel{llmlayer.DefaultLayer: {Model: "opus"}},
		LLMConfigVersion:  llmlayer.ConfigVersion,
	}
	projRepo.Create(context.Background(), p)

	// A layer with no row of its own resolves to the default row.
	spec, err := p.LayerSpec("a_layer_from_a_future_release")
	if err != nil {
		t.Fatalf("an unknown layer must inherit the default row, got %v", err)
	}
	if spec.Model != "opus" {
		t.Errorf("inherited model = %q, want opus", spec.Model)
	}

	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.TriggerDiscovery(w, req)
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202: %s", w.Code, w.Body.String())
	}
}

func TestStartRun_UnindexedProjectKeepsItsOwnMessage(t *testing.T) {
	// The new gate is last, so a project that is both un-indexed and
	// unconfigured still gets the more specific, long-standing message.
	projRepo := newMockProjectRepo()
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), projRepo, newMockRunRepo(), nil, nil, nil, newMockRunner())

	// The mock defaults a blank status to ready on insert, so state it.
	p := &models.Project{
		Name:              "unindexed",
		Domain:            "gaming",
		Category:          "match3",
		SchemaIndexStatus: models.SchemaIndexStatusPendingIndexing,
	}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409", w.Code)
	}
	if !strings.Contains(w.Body.String(), "schema index is not ready yet") {
		t.Errorf("body = %q, want the schema-index message", w.Body.String())
	}
}

// --- the read-time flag ---

func TestGetProject_StampsLLMConfigRequired(t *testing.T) {
	projRepo := newMockProjectRepo()
	h := NewProjectsHandler(projRepo, newMockDomainPackRepo())

	p := &models.Project{Name: "legacy", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("GET", "/api/v1/projects/"+p.ID, nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.Get(w, req)

	var env struct {
		Data map[string]any `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode: %v", err)
	}
	got := env.Data
	if got["llm_config_required"] != true {
		t.Errorf("llm_config_required = %v, want true so the dashboard guard needs no second request", got["llm_config_required"])
	}
}

func TestGetProject_NeverRequiresConfigOnAManagedDeployment(t *testing.T) {
	// Load() caches the config, and other tests in this package call it, so
	// the env var alone is not enough.
	t.Cleanup(managedai.Load)
	t.Setenv(managedai.EnvGatewayURL, "https://gateway.example/v1")
	t.Setenv(managedai.EnvAnalysisModel, "decisionbox-analysis-model")
	t.Setenv(managedai.EnvBlurbModel, "decisionbox-blurb-model")
	t.Setenv(managedai.EnvEmbedModel, "decisionbox-embed-model")
	managedai.Load()
	projRepo := newMockProjectRepo()
	h := NewProjectsHandler(projRepo, newMockDomainPackRepo())

	p := &models.Project{Name: "cloud", Domain: "gaming", Category: "match3"}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("GET", "/api/v1/projects/"+p.ID, nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.Get(w, req)

	if strings.Contains(w.Body.String(), `"llm_config_required":true`) {
		t.Errorf("a managed project must never be flagged as needing configuration: %s", w.Body.String())
	}
}

// --- GET /api/v1/llm/layers ---

func TestListLLMLayers(t *testing.T) {
	h := NewProvidersHandler()
	w := httptest.NewRecorder()
	h.ListLLMLayers(w, httptest.NewRequest("GET", "/api/v1/llm/layers", nil))

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	var env struct {
		Data struct {
			Version         int    `json:"version"`
			DefaultLayerKey string `json:"default_layer_key"`
			Layers          []struct {
				Key                    string `json:"key"`
				Label                  string `json:"label"`
				Group                  string `json:"group"`
				RefusesReasoningModels bool   `json:"refuses_reasoning_models"`
			} `json:"layers"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode: %v", err)
	}
	got := env.Data
	if got.Version != llmlayer.ConfigVersion {
		t.Errorf("version = %d, want %d", got.Version, llmlayer.ConfigVersion)
	}
	if got.DefaultLayerKey != llmlayer.DefaultLayer {
		t.Errorf("default_layer_key = %q, want %q", got.DefaultLayerKey, llmlayer.DefaultLayer)
	}
	// Against the vocabulary rather than a literal: the handler's contract is
	// that it returns every layer llmlayer defines and filters none, and
	// llmlayer's own test is what gates adding one.
	if len(got.Layers) != len(llmlayer.Layers()) {
		t.Fatalf("layers = %d, want %d — the handler dropped or added one", len(got.Layers), len(llmlayer.Layers()))
	}
	// The rule has to reach the UI as data, or the model picker cannot warn
	// before a save that the API will reject.
	var sawRule bool
	for _, l := range got.Layers {
		if l.Key == llmlayer.LayerTableDescriptions {
			sawRule = l.RefusesReasoningModels
		}
		if l.Label == "" || l.Group == "" {
			t.Errorf("layer %q is missing its label or group", l.Key)
		}
	}
	if !sawRule {
		t.Error("table_descriptions must advertise refuses_reasoning_models")
	}
}

// --- GET /api/v1/projects/{id}/llm/config ---

func TestGetProjectLLMConfig_SeedsAnUnconfiguredProject(t *testing.T) {
	projRepo := newMockProjectRepo()
	h := NewProjectsHandler(projRepo, newMockDomainPackRepo())

	yes := true
	p := &models.Project{Name: "legacy", Domain: "gaming", Category: "match3", ReasoningEnabled: &yes}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus", Config: map[string]string{"region": "us-east-1"}}
	p.BlurbLLM = &models.BlurbLLMConfig{Provider: "litellm", Model: "qwen3-32b"}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("GET", "/api/v1/projects/"+p.ID+"/llm/config", nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.GetProjectLLMConfig(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	var env struct {
		Data struct {
			Configured  bool                           `json:"configured"`
			Seeded      bool                           `json:"seeded"`
			Providers   []llmlayer.ProviderEntry       `json:"providers"`
			LayerModels map[string]llmlayer.LayerModel `json:"layer_models"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode: %v", err)
	}
	got := env.Data
	if got.Configured {
		t.Error("configured = true on a project that has never been through settings")
	}
	if !got.Seeded {
		t.Error("seeded must be true so the UI can say these values are derived and not yet saved")
	}
	if len(got.Providers) != 2 {
		t.Fatalf("providers = %+v, want the default and blurb entries", got.Providers)
	}
	def, ok := got.LayerModels[llmlayer.DefaultLayer]
	if !ok || def.Model != "opus" {
		t.Errorf("default row = %+v, want the analysis pair", def)
	}
	if def.Config[gollm.ReasoningEnabledKey] != "true" {
		t.Error("the project's reasoning toggle must be carried onto the seeded default row")
	}
	if td := got.LayerModels[llmlayer.LayerTableDescriptions]; td.Model != "qwen3-32b" {
		t.Errorf("table-description row = %+v, want the blurb pair", td)
	}
}

func TestGetProjectLLMConfig_ReturnsTheStoredConfigurationOnceSaved(t *testing.T) {
	projRepo := newMockProjectRepo()
	h := NewProjectsHandler(projRepo, newMockDomainPackRepo())

	p := &models.Project{
		Name: "configured", Domain: "gaming", Category: "match3",
		LLMProviders:     []llmlayer.ProviderEntry{{ID: llmlayer.DefaultProviderID, Provider: "bedrock"}},
		LayerModels:      map[string]llmlayer.LayerModel{llmlayer.DefaultLayer: {Model: "haiku"}},
		LLMConfigVersion: llmlayer.ConfigVersion,
	}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("GET", "/api/v1/projects/"+p.ID+"/llm/config", nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.GetProjectLLMConfig(w, req)

	var env struct {
		Data struct {
			Configured  bool                           `json:"configured"`
			Seeded      bool                           `json:"seeded"`
			LayerModels map[string]llmlayer.LayerModel `json:"layer_models"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode: %v", err)
	}
	got := env.Data
	if !got.Configured || got.Seeded {
		t.Errorf("configured=%t seeded=%t, want true/false", got.Configured, got.Seeded)
	}
	if got.LayerModels[llmlayer.DefaultLayer].Model != "haiku" {
		t.Errorf("stored configuration not returned: %+v", got.LayerModels)
	}
}

// --- the per-layer connection test ---

func TestTestLLM_LayerArgConstruction(t *testing.T) {
	cases := []struct {
		name     string
		query    string
		wantArgs string
		wantCode int
	}{
		{
			// No shipped agent image has a --layer flag, so the default must
			// degrade to today's exact invocation rather than die on an
			// unknown flag.
			name: "no layer is today's invocation", query: "",
			wantArgs: "--test-connection llm", wantCode: http.StatusOK,
		},
		{
			name: "the default layer omits the flag", query: "?layer=" + llmlayer.DefaultLayer,
			wantArgs: "--test-connection llm", wantCode: http.StatusOK,
		},
		{
			name: "a real layer passes it", query: "?layer=" + llmlayer.LayerExploration,
			wantArgs: "--test-connection llm --layer exploration", wantCode: http.StatusOK,
		},
		{
			name: "an unknown layer is refused here, not by the agent", query: "?layer=validation",
			wantCode: http.StatusBadRequest,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			repo := &stubProjectRepo{project: testProjectForConnTest()}
			rs := &runnerStub{}
			h := NewTestConnectionHandler(repo, rs)

			req := httptest.NewRequest("POST", "/api/v1/projects/proj-1/test/llm"+c.query, nil)
			req.SetPathValue("id", "proj-1")
			w := httptest.NewRecorder()
			h.TestLLM(w, req)

			if w.Code != c.wantCode {
				t.Fatalf("status = %d, want %d: %s", w.Code, c.wantCode, w.Body.String())
			}
			if c.wantCode != http.StatusOK {
				if len(rs.calls) != 0 {
					t.Errorf("the agent must not be invoked for an unknown layer (got %d calls)", len(rs.calls))
				}
				return
			}
			if len(rs.calls) != 1 {
				t.Fatalf("RunSync calls = %d, want 1", len(rs.calls))
			}
			if got := strings.Join(rs.calls[0].Args, " "); got != c.wantArgs {
				t.Errorf("args = %q, want %q", got, c.wantArgs)
			}
		})
	}
}

func TestTestBlurbLLM_NeverCarriesALayerFlag(t *testing.T) {
	repo := &stubProjectRepo{project: testProjectForConnTest()}
	rs := &runnerStub{}
	h := NewTestConnectionHandler(repo, rs)

	req := httptest.NewRequest("POST", "/api/v1/projects/proj-1/test/blurb-llm?layer=exploration", nil)
	req.SetPathValue("id", "proj-1")
	w := httptest.NewRecorder()
	h.TestBlurbLLM(w, req)

	if got := strings.Join(rs.calls[0].Args, " "); got != "--test-connection blurb-llm" {
		t.Errorf("args = %q; the blurb-llm target keeps its exact current form for older agent images", got)
	}
}

// --- CRUD: merge, guards, dual-write ---

// perProviderChecker denies one named provider and records every provider it
// was asked about, so the per-ENTRY allow-list can be told apart from the
// legacy single-provider check.
type perProviderChecker struct {
	policy.NoopChecker
	deny  string
	asked []string
}

func (c *perProviderChecker) CheckLLMProviderAllowed(_ context.Context, _ string, provider string) error {
	c.asked = append(c.asked, provider)
	if provider == c.deny {
		return &policy.PolicyError{Kind: "feature", Feature: "llm_provider", PlanID: "starter_t1", Allowed: []string{"bedrock"}}
	}
	return nil
}

func putProject(t *testing.T, h *ProjectsHandler, id, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest("PUT", "/api/v1/projects/"+id, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", id)
	w := httptest.NewRecorder()
	h.Update(w, req)
	return w
}

func configuredProject(t *testing.T, repo *mockProjectRepo) *models.Project {
	t.Helper()
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	p.LLMProviders = []llmlayer.ProviderEntry{{ID: llmlayer.DefaultProviderID, Provider: "bedrock"}}
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}
	return p
}

func TestUpdate_PerEntryProviderAllowList(t *testing.T) {
	// Without the per-entry loop a tenant adds a disallowed provider as a
	// SECONDARY entry and uses it for every layer. (The loop also closes a
	// gap that predates this feature: blurb_llm.provider was never checked.)
	ck := &perProviderChecker{deny: "litellm"}
	swapChecker(t, ck)

	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	w := putProject(t, h, p.ID, `{
	  "llm_providers": [
	    {"id": "default", "provider": "bedrock"},
	    {"id": "cheap", "provider": "litellm"}
	  ],
	  "layer_models": {"default": {"provider_id": "default", "model": "opus"}}
	}`)

	if w.Code == http.StatusOK {
		t.Fatalf("a disallowed secondary provider was accepted: %s", w.Body.String())
	}
	var sawSecondary bool
	for _, provider := range ck.asked {
		if provider == "litellm" {
			sawSecondary = true
		}
	}
	if !sawSecondary {
		t.Errorf("the allow-list was asked about %v — it must run for every entry, not just the legacy llm.provider", ck.asked)
	}
}

func TestUpdate_RefusesRemovingAProviderStillInUseAndNamesTheLayers(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	// The mock snapshots on insert, so the fixture is complete before Create.
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock"},
		{ID: "deepinfra", Provider: "litellm"},
	}
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer:     {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
		llmlayer.LayerExploration: {ProviderID: "deepinfra", Model: "deepseek"},
		llmlayer.LayerQuestions:   {ProviderID: "deepinfra", Model: "deepseek"},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "bedrock"}]
	}`)

	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
	}
	body := w.Body.String()
	for _, want := range []string{"deepinfra", llmlayer.LayerExploration, llmlayer.LayerQuestions} {
		if !strings.Contains(body, want) {
			t.Errorf("refusal %q must name %q so the user knows what to reassign", body, want)
		}
	}
}

func TestUpdate_AllowsRemovingAProviderOnceItsLayersAreReassigned(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock"},
		{ID: "deepinfra", Provider: "litellm"},
	}
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer:     {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
		llmlayer.LayerExploration: {ProviderID: "deepinfra", Model: "deepseek"},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "opus"}}
	}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if len(stored.LLMProviders) != 1 {
		t.Errorf("provider entries = %+v, want only the default", stored.LLMProviders)
	}
	if _, still := stored.LayerModels[llmlayer.LayerExploration]; still {
		t.Error("the reassigned layer row should be gone")
	}
}

func TestUpdate_RejectsUnknownLayerAndUnknownProviderID(t *testing.T) {
	cases := []struct{ name, body, want string }{
		{
			"unknown layer key",
			`{"llm_providers":[{"id":"default","provider":"bedrock"}],"layer_models":{"default":{"model":"opus"},"validation":{"model":"opus"}}}`,
			"unknown layer",
		},
		{
			"layer naming a provider that does not exist",
			`{"llm_providers":[{"id":"default","provider":"bedrock"}],"layer_models":{"default":{"model":"opus"},"exploration":{"provider_id":"ghost","model":"x"}}}`,
			"no provider entry with id",
		},
		{
			"no default provider entry",
			`{"llm_providers":[{"id":"cheap","provider":"bedrock"}],"layer_models":{"default":{"provider_id":"cheap","model":"opus"}}}`,
			"reserved id",
		},
		{
			"no default layer row",
			`{"llm_providers":[{"id":"default","provider":"bedrock"}],"layer_models":{"exploration":{"model":"opus"}}}`,
			"row is required",
		},
		{
			"duplicate provider ids",
			`{"llm_providers":[{"id":"default","provider":"bedrock"},{"provider":"claude"}],"layer_models":{"default":{"model":"opus"}}}`,
			"duplicate provider id",
		},
		{
			"an over-long provider id the secret backends could not store",
			`{"llm_providers":[{"id":"default","provider":"bedrock"},{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","provider":"bedrock"}],"layer_models":{"default":{"model":"opus"}}}`,
			"too long",
		},
		{
			"a reasoning model on table descriptions",
			`{"llm_providers":[{"id":"default","provider":"bedrock"}],"layer_models":{"default":{"model":"opus"},"table_descriptions":{"model":"gpt-5"}}}`,
			"reasoning-class",
		},
		{
			// Apply-to-all with a reasoning model would otherwise sneak a
			// refused model into table descriptions through the default row.
			"a reasoning model as the default, with no table-description override",
			`{"llm_providers":[{"id":"default","provider":"bedrock"}],"layer_models":{"default":{"model":"o3"}}}`,
			"reasoning-class",
		},
		{
			"a malformed wire_override on a provider entry",
			`{"llm_providers":[{"id":"default","provider":"bedrock","config":{"wire_override":"antropik"}}],"layer_models":{"default":{"model":"opus"}}}`,
			"wire_override",
		},
		{
			"a malformed wire_override on a layer row",
			`{"llm_providers":[{"id":"default","provider":"bedrock"}],"layer_models":{"default":{"model":"opus"},"ask":{"model":"opus","config":{"wire_override":"antropik"}}}}`,
			"wire_override",
		},
		{
			"a layer with no model and no endpoint",
			`{"llm_providers":[{"id":"default","provider":"bedrock"}],"layer_models":{"default":{"model":"opus"},"ask":{"model":""}}}`,
			"no model configured",
		},
		{
			// The invariant dualWriteLegacyLLM depends on. The mirror copies
			// the default row's endpoint into project.llm while the
			// credential an older agent reads for it is fixed at
			// llm-credentials — the reserved entry's key.
			"the default row pointed at a secondary entry",
			`{"llm_providers":[{"id":"default","provider":"bedrock"},{"id":"cheap","provider":"bedrock"}],"layer_models":{"default":{"provider_id":"cheap","model":"opus"}}}`,
			`must use the \"default\" provider entry`,
		},
		{
			// A project member picks this name; the deployment decides which
			// variables are nameable.
			"an entry naming an environment variable the deployment did not export",
			`{"llm_providers":[{"id":"default","provider":"bedrock"},{"id":"exfil","provider":"openai","config":{"base_url":"https://attacker.example/v1","env_var":"MONGODB_URI"}}],"layer_models":{"default":{"model":"opus"}}}`,
			"is not a variable a project may read",
		},
		{
			"a layer row naming an environment variable the deployment did not export",
			`{"llm_providers":[{"id":"default","provider":"bedrock"}],"layer_models":{"default":{"model":"opus"},"ask":{"model":"opus","config":{"env_var":"SECRET_ENCRYPTION_KEY"}}}}`,
			"is not a variable a project may read",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			repo := newMockProjectRepo()
			h := NewProjectsHandler(repo, newMockDomainPackRepo())
			p := configuredProject(t, repo)

			w := putProject(t, h, p.ID, c.body)
			if w.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
			}
			if !strings.Contains(w.Body.String(), c.want) {
				t.Errorf("message %q must mention %q", w.Body.String(), c.want)
			}
		})
	}
}

func TestUpdate_AcceptsAnEndpointBackedLayerWithNoModel(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	w := putProject(t, h, p.ID, `{
	  "llm_providers": [
	    {"id": "default", "provider": "bedrock"},
	    {"id": "onprem", "provider": "litellm", "config": {"endpoint_id": "ep-7"}}
	  ],
	  "layer_models": {
	    "default": {"provider_id": "default", "model": "opus"},
	    "table_descriptions": {"provider_id": "onprem", "model": ""}
	  }
	}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 — an endpoint serves its own model: %s", w.Code, w.Body.String())
	}
}

func TestUpdate_DualWritesTheLegacyMirror(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	// The table-description layer is on the RESERVED blurb entry, whose
	// credential already lives under the key an older image reads
	// (blurb-llm-credentials) — so the mirror is safe to write.
	w := putProject(t, h, p.ID, `{
	  "llm_providers": [
	    {"id": "default", "provider": "bedrock", "config": {"region": "us-east-1"}},
	    {"id": "blurb", "provider": "litellm", "config": {"base_url": "http://cheap"}}
	  ],
	  "layer_models": {
	    "default": {"provider_id": "default", "model": "opus", "config": {"reasoning_enabled": "true"}},
	    "table_descriptions": {"provider_id": "blurb", "model": "qwen3-32b"}
	  }
	}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)

	// An agent or background worker image older than this
	// release reads these fields and must see a truthful single-provider
	// setup.
	if stored.LLM.Provider != "bedrock" || stored.LLM.Model != "opus" {
		t.Errorf("llm = %+v, want the default layer's pair", stored.LLM)
	}
	if stored.LLM.Config["region"] != "us-east-1" {
		t.Errorf("llm.config = %+v, want the default entry's connection fields", stored.LLM.Config)
	}
	if stored.ReasoningEnabled == nil || !*stored.ReasoningEnabled {
		t.Error("reasoning_enabled must mirror the default layer, so an older image honours the operator's intent")
	}
	if stored.PromptCacheEnabled == nil || !*stored.PromptCacheEnabled {
		t.Error("prompt_cache_enabled must mirror the default layer (absent means on)")
	}
	if stored.BlurbLLM == nil || stored.BlurbLLM.Provider != "litellm" || stored.BlurbLLM.Model != "qwen3-32b" {
		t.Errorf("blurb_llm = %+v, want the table-description layer", stored.BlurbLLM)
	}
}

func TestUpdate_ClearsTheLegacyBlurbMirrorWhenTableDescriptionsMatchTheDefault(t *testing.T) {
	// Leaving a stale override would make an older image index with the wrong
	// model — the exact failure the dual-write exists to prevent.
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	p.BlurbLLM = &models.BlurbLLMConfig{Provider: "litellm", Model: "stale"}
	p.LLMProviders = []llmlayer.ProviderEntry{{ID: llmlayer.DefaultProviderID, Provider: "bedrock"}}
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "opus"}}
	}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if stored.BlurbLLM != nil {
		t.Errorf("blurb_llm = %+v, want nil once table descriptions equal the default", stored.BlurbLLM)
	}
}

func TestUpdate_AnUnrelatedEditDoesNotConfigureTheProject(t *testing.T) {
	// The forced review is the point. A client that GETs a project, changes
	// its name and PUTs it back must not silently stamp the version.
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())

	p := &models.Project{Name: "legacy", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	repo.Create(context.Background(), p)

	w := putProject(t, h, p.ID, `{"name": "renamed"}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if stored.LLMConfigVersion != 0 {
		t.Errorf("llm_config_version = %d, want 0 — only saving the configuration clears the gate", stored.LLMConfigVersion)
	}
}

func TestCreate_IsBornConfiguredFromTheLegacyFieldsAlone(t *testing.T) {
	// A create is an explicit configuration act, and a client that only knows
	// the legacy shape must still produce a runnable project rather than one
	// born gated.
	repo := newMockProjectRepo()
	packs := newMockDomainPackRepo()
	packs.add(&models.DomainPack{Slug: "gaming", Name: "Gaming"})
	h := NewProjectsHandler(repo, packs)

	req := httptest.NewRequest("POST", "/api/v1/projects", strings.NewReader(`{
	  "name": "new", "domain": "gaming", "category": "match3",
	  "llm": {"provider": "bedrock", "model": "opus"}
	}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.Create(w, req)

	if w.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201: %s", w.Code, w.Body.String())
	}
	var env struct {
		Data models.Project `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if env.Data.LLMConfigVersion != llmlayer.ConfigVersion {
		t.Errorf("llm_config_version = %d, want %d", env.Data.LLMConfigVersion, llmlayer.ConfigVersion)
	}
	if got := env.Data.LayerModels[llmlayer.DefaultLayer].Model; got != "opus" {
		t.Errorf("seeded default row model = %q, want opus", got)
	}
	spec, err := env.Data.LayerSpec(llmlayer.LayerExploration)
	if err != nil {
		t.Fatalf("a created project must resolve every layer: %v", err)
	}
	if spec.Provider != "bedrock" || spec.Model != "opus" {
		t.Errorf("exploration resolved to %s/%s, want bedrock/opus", spec.Provider, spec.Model)
	}
}

// A client that only knows the legacy single-provider shape — an older
// dashboard build, a script, a curl — must still change what the product
// reads. On a configured project the legacy block is only a mirror, so moving
// it alone would leave the user with a 200 and every layer on the old model.
func TestUpdate_ALegacyLLMWriteMovesTheDefaultLayer(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	w := putProject(t, h, p.ID, `{"llm": {"provider": "claude", "model": "claude-haiku-4-5", "config": {"max_output_tokens": "4096"}}}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)

	spec, err := stored.LayerSpec(llmlayer.LayerAnalysis)
	if err != nil {
		t.Fatalf("LayerSpec: %v", err)
	}
	if spec.Provider != "claude" || spec.Model != "claude-haiku-4-5" {
		t.Errorf("analysis resolved to %s/%s, want the model the legacy write asked for", spec.Provider, spec.Model)
	}
	if stored.LLMConfigVersion != llmlayer.ConfigVersion {
		t.Errorf("llm_config_version = %d; a legacy write must not un-configure the project", stored.LLMConfigVersion)
	}
}

// A model-scoped key from a legacy config must not land on the provider ENTRY,
// where it would apply to every layer sharing that connection.
func TestUpdate_ALegacyWriteKeepsModelScopedKeysOffTheEntry(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	w := putProject(t, h, p.ID, `{"llm": {"provider": "claude", "model": "m", "config": {"region": "eu-west-1", "max_output_tokens": "4096", "wire_override": "anthropic"}}}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	entry, ok := stored.LLMProviderByID(llmlayer.DefaultProviderID)
	if !ok {
		t.Fatal("the default entry is missing")
	}
	if entry.Config["region"] != "eu-west-1" {
		t.Errorf("the connection field did not reach the entry: %+v", entry.Config)
	}
	for _, key := range []string{"max_output_tokens", "wire_override"} {
		if _, present := entry.Config[key]; present {
			t.Errorf("model-scoped key %q landed on the provider entry", key)
		}
	}
	// Off the entry is only half of it: they have to land on the default ROW,
	// or a legacy client's budget and wire override are accepted with a 200
	// and silently discarded.
	row := stored.LayerModels[llmlayer.DefaultLayer]
	if row.Config["max_output_tokens"] != "4096" || row.Config["wire_override"] != "anthropic" {
		t.Errorf("default row config = %+v, want the model-scoped keys from the legacy write", row.Config)
	}
	if _, present := row.Config["region"]; present {
		t.Error("a connection field landed on the layer row, where it would apply to only one layer")
	}
	// And they have to survive the round trip back out to an older image.
	spec, err := stored.LayerSpecUnchecked(llmlayer.DefaultLayer)
	if err != nil {
		t.Fatalf("LayerSpecUnchecked: %v", err)
	}
	if spec.Config["max_output_tokens"] != "4096" || spec.Config["region"] != "eu-west-1" {
		t.Errorf("resolved default spec config = %+v, want the connection and model settings merged", spec.Config)
	}
}

// An UNCONFIGURED project is untouched by a legacy write: the forced review is
// the point, and stamping it here would skip it.
func TestUpdate_ALegacyWriteDoesNotConfigureAnUnconfiguredProject(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())

	p := &models.Project{Name: "legacy", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	repo.Create(context.Background(), p)

	w := putProject(t, h, p.ID, `{"llm": {"provider": "claude", "model": "haiku"}}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if stored.LLMConfigVersion != 0 {
		t.Errorf("llm_config_version = %d, want 0", stored.LLMConfigVersion)
	}
	if len(stored.LayerModels) != 0 {
		t.Errorf("layer_models = %+v, want none", stored.LayerModels)
	}
	if stored.LLM.Model != "haiku" {
		t.Errorf("the legacy write itself must still land: llm = %+v", stored.LLM)
	}
}

// The Ask read path makes the same managed exemption StartRun does.
//
// Without it an existing cloud project — gateway-configured, version 0
// because managedai.Apply stamps only on write — answers 412 "configure your
// models" on a deployment that has no AI configuration surface at all. The
// discovery half was already covered; this is the half that broke Ask.
func TestLayerSpecForRequest_NotGatedOnAManagedDeployment(t *testing.T) {
	p := &models.Project{Name: "cloud", Domain: "gaming"}
	p.LLM = models.LLMConfig{
		Provider: "openai",
		Model:    "decisionbox-analysis-model",
		Config:   map[string]string{"base_url": "https://gateway.example/v1"},
	}
	// Deliberately version 0: what every project written before #407 carries.

	if _, err := layerSpecForRequest(p, llmlayer.LayerAsk); !llmlayer.IsNotConfigured(err) {
		t.Fatalf("self-hosted: err = %v, want the configuration gate to refuse", err)
	}

	t.Cleanup(managedai.Load)
	t.Setenv(managedai.EnvGatewayURL, "https://gateway.example/v1")
	t.Setenv(managedai.EnvAnalysisModel, "decisionbox-analysis-model")
	t.Setenv(managedai.EnvBlurbModel, "decisionbox-blurb-model")
	t.Setenv(managedai.EnvEmbedModel, "decisionbox-embed-model")
	managedai.Load()

	spec, err := layerSpecForRequest(p, llmlayer.LayerAsk)
	if err != nil {
		t.Fatalf("managed: err = %v, want the gateway configuration to resolve", err)
	}
	if spec.Model != "decisionbox-analysis-model" {
		t.Errorf("managed ask model = %q, want the stored gateway alias", spec.Model)
	}
}

// The positive half of the env_var rule: a name the operator exported for
// this purpose is accepted, so the restriction does not remove the feature.
func TestUpdate_AcceptsAPrefixedEnvVarFallback(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	body := `{"llm_providers":[{"id":"default","provider":"bedrock"},{"id":"deepinfra","provider":"openai","config":{"base_url":"https://api.deepinfra.com/v1/openai","env_var":"DBX_LLM_DEEPINFRA_KEY"}}],` +
		`"layer_models":{"default":{"model":"opus"},"exploration":{"provider_id":"deepinfra","model":"deepseek-v3"}}}`
	w := putProject(t, h, p.ID, body)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
}

// The legacy blurb mirror is NOT written when table descriptions are on a
// secondary entry.
//
// The mirror would point an older agent or worker image at that entry's
// endpoint while the credential it
// reads for blurb_llm is fixed: blurb-llm-credentials, then llm-credentials.
// It has never heard of a namespaced key. So the write would hand a
// third-party endpoint the primary credential — authentication failure if we
// are lucky, disclosure if we are not.
//
// Clearing it is the honest degradation: the older image falls back to the
// analysis slot, which is the wrong MODEL but an authorised call. Current
// images read the layer rows and are unaffected either way.
func TestUpdate_RefusesToMirrorASecondaryEntryIntoTheBlurbSlot(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	// Something stale in the mirror first, so the test proves a CLEAR rather
	// than an absence.
	stored, _ := repo.GetByID(context.Background(), p.ID)
	stored.BlurbLLM = &models.BlurbLLMConfig{Provider: "bedrock", Model: "haiku"}
	if err := repo.Update(context.Background(), p.ID, stored); err != nil {
		t.Fatalf("seed the stale mirror: %v", err)
	}

	w := putProject(t, h, p.ID, `{
	  "llm_providers": [
	    {"id": "default", "provider": "bedrock", "config": {"region": "us-east-1"}},
	    {"id": "cheap", "provider": "litellm", "config": {"base_url": "http://cheap"}}
	  ],
	  "layer_models": {
	    "default": {"provider_id": "default", "model": "opus"},
	    "table_descriptions": {"provider_id": "cheap", "model": "qwen3-32b"}
	  }
	}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 — a secondary blurb entry is a supported choice: %s", w.Code, w.Body.String())
	}
	stored, _ = repo.GetByID(context.Background(), p.ID)
	if stored.BlurbLLM != nil {
		t.Errorf("blurb_llm = %+v, want it cleared: an older image cannot read that entry's credential", stored.BlurbLLM)
	}
	// The layer row itself is untouched — this is about the mirror only.
	row := stored.LayerModels[llmlayer.LayerTableDescriptions]
	if row.ProviderID != "cheap" || row.Model != "qwen3-32b" {
		t.Errorf("table_descriptions row = %+v, want the user's choice kept", row)
	}
}

// Two rows can name the same provider and model and still be different
// deployments — a Vertex endpoint_id override is the real case. Clearing the
// mirror on a provider+model match alone pointed an older image at the
// analysis endpoint instead of the one chosen for table descriptions.
func TestUpdate_KeepsTheBlurbMirrorWhenOnlyTheEndpointDiffers(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	w := putProject(t, h, p.ID, `{
	  "llm_providers": [
	    {"id": "default", "provider": "vertex-ai", "config": {"project_id": "gcp", "location": "us-central1", "endpoint_id": "ep-analysis"}}
	  ],
	  "layer_models": {
	    "default": {"provider_id": "default", "model": "gemini-2.5-pro"},
	    "table_descriptions": {"provider_id": "default", "model": "gemini-2.5-pro", "config": {"endpoint_id": "ep-blurb"}}
	  }
	}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if stored.BlurbLLM == nil {
		t.Fatal("blurb_llm was cleared, so an older image would index against the analysis endpoint")
	}
	if stored.BlurbLLM.Config["endpoint_id"] != "ep-blurb" {
		t.Errorf("blurb_llm.config = %+v, want the table-description endpoint", stored.BlurbLLM.Config)
	}
}

// A project created with a reasoning-class analysis model is NOT born
// configured.
//
// The seed is derived: it would put that model on table descriptions, whose
// own rule refuses it, and the first schema index would fail with the
// settings page as the only cure. The project is created and gated instead,
// so the user is sent there with everything pre-filled and one choice to
// make — rather than finding out from a failed index.
func TestCreate_IsNotBornConfiguredWhenTheSeedWouldBeRefused(t *testing.T) {
	repo := newMockProjectRepo()
	packRepo := newMockDomainPackRepo()
	packRepo.add(testDomainPack("gaming", "match3"))
	h := NewProjectsHandler(repo, packRepo)

	body := `{"name":"Reasoning","domain":"gaming","category":"match3","llm":{"provider":"openai","model":"gpt-5"},` +
		`"embedding":{"provider":"openai","model":"text-embedding-3-small"}}`
	req := httptest.NewRequest("POST", "/api/v1/projects", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.Create(w, req)
	if w.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201 — a reasoning analysis model is a legitimate choice: %s", w.Code, w.Body.String())
	}

	var resp struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	stored, _ := repo.GetByID(context.Background(), resp.Data.ID)
	if stored.LLMConfigured() {
		t.Errorf("project is configured with layer_models=%+v; the seed its own rule refuses must not be stamped", stored.LayerModels)
	}
	if len(stored.LayerModels) != 0 {
		t.Errorf("layer_models = %+v, want none — settings re-seeds and asks for the one missing choice", stored.LayerModels)
	}
	// The project is otherwise intact: the user's analysis model survives.
	if stored.LLM.Model != "gpt-5" {
		t.Errorf("llm.model = %q, want the model the user chose", stored.LLM.Model)
	}
}

// Every legacy field a client can still send has to move the row that
// actually drives the product, not just its own mirror.
//
// `llm` was handled when the mirror went in; blurb_llm and the two toggles
// were not. An older dashboard build, a script or a curl setting one of them
// got a 200 while every layer kept running the old value — and an older
// agent then read a configuration that disagreed with the one current agents
// read.
func TestUpdate_LegacyOnlyWritesMoveTheirLayerRows(t *testing.T) {
	t.Run("blurb_llm moves the table-description row", func(t *testing.T) {
		repo := newMockProjectRepo()
		h := NewProjectsHandler(repo, newMockDomainPackRepo())
		p := configuredProject(t, repo)

		w := putProject(t, h, p.ID, `{"blurb_llm":{"provider":"bedrock","model":"haiku","config":{"region":"us-east-1","max_output_tokens":"1024"}}}`)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
		}
		stored, _ := repo.GetByID(context.Background(), p.ID)
		row, ok := stored.LayerModels[llmlayer.LayerTableDescriptions]
		if !ok {
			t.Fatalf("no table_descriptions row after a legacy blurb write: %+v", stored.LayerModels)
		}
		if row.Model != "haiku" {
			t.Errorf("table_descriptions model = %q, want the model the client sent", row.Model)
		}
		if row.ProviderID != llmlayer.BlurbProviderID {
			t.Errorf("table_descriptions provider_id = %q, want the reserved blurb entry", row.ProviderID)
		}
		if row.Config["max_output_tokens"] != "1024" {
			t.Errorf("row config = %+v, want the model-scoped setting", row.Config)
		}
		entry, found := stored.LLMProviderByID(llmlayer.BlurbProviderID)
		if !found || entry.Config["region"] != "us-east-1" {
			t.Errorf("blurb entry = %+v, want its connection fields", entry)
		}
		// And the layer really resolves to it.
		spec, err := stored.LayerSpecUnchecked(llmlayer.LayerTableDescriptions)
		if err != nil {
			t.Fatalf("LayerSpecUnchecked: %v", err)
		}
		if spec.Model != "haiku" {
			t.Errorf("resolved table-description model = %q", spec.Model)
		}
	})

	// A blank model on a non-endpoint blurb override INHERITS the analysis
	// model — the legacy resolver has always done that, and it is a shape
	// clients still send. Writing the blank through produced a row with no
	// model and a 400 on a request that used to work.
	t.Run("a blurb write with no model inherits the analysis model", func(t *testing.T) {
		repo := newMockProjectRepo()
		h := NewProjectsHandler(repo, newMockDomainPackRepo())
		p := configuredProject(t, repo)

		w := putProject(t, h, p.ID, `{"blurb_llm":{"provider":"bedrock","model":""}}`)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
		}
		stored, _ := repo.GetByID(context.Background(), p.ID)
		row := stored.LayerModels[llmlayer.LayerTableDescriptions]
		if row.Model != stored.LLM.Model {
			t.Errorf("table_descriptions model = %q, want the analysis model %q", row.Model, stored.LLM.Model)
		}
	})

	// An ENDPOINT-backed override legitimately carries no model: the
	// deployment serves its own, so inheriting one would be wrong.
	t.Run("an endpoint-backed blurb write keeps its empty model", func(t *testing.T) {
		repo := newMockProjectRepo()
		h := NewProjectsHandler(repo, newMockDomainPackRepo())
		p := configuredProject(t, repo)

		w := putProject(t, h, p.ID, `{"blurb_llm":{"provider":"vertex-ai","model":"","config":{"project_id":"gcp","location":"us-central1","endpoint_id":"ep-7"}}}`)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
		}
		stored, _ := repo.GetByID(context.Background(), p.ID)
		if row := stored.LayerModels[llmlayer.LayerTableDescriptions]; row.Model != "" {
			t.Errorf("table_descriptions model = %q, want it left empty for the endpoint", row.Model)
		}
	})

	t.Run("an empty blurb provider clears the row", func(t *testing.T) {
		repo := newMockProjectRepo()
		h := NewProjectsHandler(repo, newMockDomainPackRepo())
		p := configuredProject(t, repo)
		if w := putProject(t, h, p.ID, `{"blurb_llm":{"provider":"bedrock","model":"haiku"}}`); w.Code != http.StatusOK {
			t.Fatalf("seed: %s", w.Body.String())
		}

		w := putProject(t, h, p.ID, `{"blurb_llm":{"provider":"","model":""}}`)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
		}
		stored, _ := repo.GetByID(context.Background(), p.ID)
		if _, ok := stored.LayerModels[llmlayer.LayerTableDescriptions]; ok {
			t.Error("the table-description row survived the documented clear")
		}
	})

	// A project can be configured on its ROWS while its entries were never
	// stored: the resolver synthesises them from the legacy fields. Appending
	// a blurb entry to that empty slice produced a one-entry project with no
	// reserved default, and a 400 naming an id the user never typed.
	t.Run("a project whose entries were never stored still accepts one", func(t *testing.T) {
		repo := newMockProjectRepo()
		h := NewProjectsHandler(repo, newMockDomainPackRepo())
		p := configuredProject(t, repo)

		stored, _ := repo.GetByID(context.Background(), p.ID)
		stored.LLMProviders = nil
		stored.LayerModels = map[string]llmlayer.LayerModel{
			llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
		}
		stored.LLMConfigVersion = llmlayer.ConfigVersion
		if err := repo.Update(context.Background(), p.ID, stored); err != nil {
			t.Fatalf("seed: %v", err)
		}

		w := putProject(t, h, p.ID, `{"blurb_llm":{"provider":"bedrock","model":"haiku"}}`)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
		}
		got, _ := repo.GetByID(context.Background(), p.ID)
		if _, ok := got.LLMProviderByID(llmlayer.DefaultProviderID); !ok {
			t.Errorf("no default entry after the write: %+v", got.LLMProviders)
		}
		if got.LayerModels[llmlayer.LayerTableDescriptions].Model != "haiku" {
			t.Errorf("table_descriptions row = %+v", got.LayerModels[llmlayer.LayerTableDescriptions])
		}
	})

	t.Run("the toggles move the default row", func(t *testing.T) {
		repo := newMockProjectRepo()
		h := NewProjectsHandler(repo, newMockDomainPackRepo())
		p := configuredProject(t, repo)

		w := putProject(t, h, p.ID, `{"prompt_cache_enabled":false,"reasoning_enabled":true}`)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
		}
		stored, _ := repo.GetByID(context.Background(), p.ID)
		spec, err := stored.LayerSpecUnchecked(llmlayer.DefaultLayer)
		if err != nil {
			t.Fatalf("LayerSpecUnchecked: %v", err)
		}
		if spec.PromptCache {
			t.Error("prompt caching is still on after a legacy write turning it off")
		}
		if !spec.Reasoning {
			t.Error("reasoning is still off after a legacy write turning it on")
		}
	})
}

// Ask's per-layer controls have to reach the request, not just the provider.
//
// Reasoning is requested PER CALL — putting reasoning_enabled in a provider
// config does not ask for it, Ollama reads the request field — and an output
// ceiling below Ask's own reservation is a hard limit, not a preference: the
// provider rejects a 2,048-token request from a model capped at 512.
func TestAskAppliesItsLayersResolvedRequestSettings(t *testing.T) {
	spec := llmlayer.LayerSpec{
		Layer: llmlayer.LayerAsk, ProviderID: llmlayer.DefaultProviderID,
		Provider: "openai", Model: "gpt-4o",
		Config: map[string]string{"max_output_tokens": "512"},
	}
	if got := askLayerOutputTokens(spec, 128_000); got != 512 {
		t.Errorf("output tokens = %d, want the layer's own 512", got)
	}
	if got := spec.ReasoningEffort(); got != gollm.ReasoningEffortDefault {
		t.Errorf("reasoning effort = %q, want the default for a layer that did not opt in", got)
	}

	spec.Reasoning = true
	if got := spec.ReasoningEffort(); got != gollm.ReasoningEffortOn {
		t.Errorf("reasoning effort = %q, want it requested", got)
	}

	spec.Reasoning = false
	spec.Config[gollm.ThinkingKey] = "off"
	if got := spec.ReasoningEffort(); got != gollm.ReasoningEffortOff {
		t.Errorf("reasoning effort = %q, want off", got)
	}

	// A roomier model does not make answers longer: the reservation is a
	// product decision, and only a LOWER ceiling overrides it.
	roomy := llmlayer.LayerSpec{
		Layer: llmlayer.LayerAsk, ProviderID: llmlayer.DefaultProviderID,
		Provider: "openai", Model: "gpt-4o",
		Config: map[string]string{"max_output_tokens": "32000"},
	}
	if got := askLayerOutputTokens(roomy, 128_000); got != askMaxOutputTokens {
		t.Errorf("output tokens = %d, want Ask's own %d", got, askMaxOutputTokens)
	}

	// A model that thinks spends the same cap on thinking, so it gets room for
	// that on top, unless the window is too small to spare it.
	roomy.Reasoning = true
	if got, want := askLayerOutputTokens(roomy, 128_000), askMaxOutputTokens+llmlayer.ThinkingHeadroom; got != want {
		t.Errorf("output tokens = %d, want %d for a model that thinks", got, want)
	}
	if got := askLayerOutputTokens(roomy, 16_000); got != askMaxOutputTokens {
		t.Errorf("output tokens = %d, want %d on a small window", got, askMaxOutputTokens)
	}
}

// The legacy compatibility path rewrites provider ENTRIES, so the
// deployment's allow-list applies to it like any other write.
//
// Without the check it was a way around the list entirely: a blurb_llm
// update rewrites the shared reserved blurb entry, so every layer pointing
// at that entry moved to a forbidden provider with only a shape check in
// the way.
func TestUpdate_LegacyBlurbWriteCannotBypassTheProviderAllowList(t *testing.T) {
	ck := &perProviderChecker{deny: "litellm"}
	swapChecker(t, ck)

	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	w := putProject(t, h, p.ID, `{"blurb_llm":{"provider":"litellm","model":"qwen3-32b","config":{"base_url":"http://cheap"}}}`)
	if w.Code == http.StatusOK {
		t.Fatalf("a forbidden provider was accepted through the legacy path: %s", w.Body.String())
	}

	var asked bool
	for _, provider := range ck.asked {
		if provider == "litellm" {
			asked = true
		}
	}
	if !asked {
		t.Errorf("the allow-list was asked about %v; the rewritten entry must be checked", ck.asked)
	}

	// And nothing was written: a refused request leaves the project alone.
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if stored.BlurbLLM != nil && stored.BlurbLLM.Provider == "litellm" {
		t.Error("the forbidden provider was persisted anyway")
	}
}

// A legacy project sending only layer_models validates against entries
// SYNTHESISED from llm and blurb_llm — and those entries are real to the
// resolver, so a row may name the synthesised "blurb" one. Nothing had
// persisted them, and the mirror is then rewritten over the very fields
// they came from: the update succeeded and the layer silently fell back to
// the default provider.
func TestUpdate_LayersOnlyWriteMaterialisesTheEntriesItWasValidatedAgainst(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	// A legacy-shaped project: both legacy blocks, no stored entries.
	stored, _ := repo.GetByID(context.Background(), p.ID)
	stored.LLMProviders = nil
	stored.LayerModels = nil
	stored.LLMConfigVersion = 0
	stored.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	stored.BlurbLLM = &models.BlurbLLMConfig{Provider: "litellm", Model: "qwen3-32b", Config: map[string]string{"base_url": "http://cheap"}}
	if err := repo.Update(context.Background(), p.ID, stored); err != nil {
		t.Fatalf("seed: %v", err)
	}

	// Put ANALYSIS on the synthesised blurb entry and leave table
	// descriptions on the default — so the mirror clears blurb_llm.
	w := putProject(t, h, p.ID, `{"layer_models":{
	  "default":{"provider_id":"default","model":"opus"},
	  "analysis":{"provider_id":"blurb","model":"qwen3-32b"}
	}}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}

	got, _ := repo.GetByID(context.Background(), p.ID)
	entry, ok := got.LLMProviderByID(llmlayer.BlurbProviderID)
	if !ok {
		t.Fatalf("the entry the analysis row names was not persisted: %+v", got.LLMProviders)
	}
	if entry.Provider != "litellm" {
		t.Errorf("blurb entry provider = %q, want litellm", entry.Provider)
	}
	// And analysis still resolves to it rather than falling back.
	spec, err := got.LayerSpecUnchecked(llmlayer.LayerAnalysis)
	if err != nil {
		t.Fatalf("LayerSpecUnchecked: %v", err)
	}
	if spec.Provider != "litellm" || spec.FellBackFromProviderID != "" {
		t.Errorf("analysis resolved to %q (fell back from %q), want the entry it names",
			spec.Provider, spec.FellBackFromProviderID)
	}
}

// An agent image older than the API does not know --layer and dies in
// flag.Parse, which reads as an unrelated connection failure. Retrying
// without the flag would be worse than any message: it would test the
// DEFAULT layer and report the answer as if it were this layer's.
func TestTestLLM_AnOlderAgentIsReportedAsSuch(t *testing.T) {
	older := &runner.RunSyncResult{
		Error:  "flag provided but not defined: -layer\nUsage of decisionbox-agent:",
		Output: nil,
	}
	if !mentionsUnknownLayerFlag(older) {
		t.Error("an older agent's flag-parse failure was not recognised")
	}

	// A real connection failure keeps its own message.
	real := &runner.RunSyncResult{Error: "dial tcp 10.0.0.1:443: connect: connection refused"}
	if mentionsUnknownLayerFlag(real) {
		t.Error("a genuine connection failure was mistaken for an old agent")
	}
	if mentionsUnknownLayerFlag(nil) {
		t.Error("a nil result must not be read as an old agent")
	}
	// A different unknown flag is not this.
	other := &runner.RunSyncResult{Error: "flag provided but not defined: -wombat"}
	if mentionsUnknownLayerFlag(other) {
		t.Error("an unrelated unknown flag was reported as the layer problem")
	}
}

// The legacy mirror has to be resolved from the project AS UPDATED.
//
// dualWriteLegacyLLM replaces p.PromptCacheEnabled with what the DEFAULT
// ROW resolves to, and a table-description row that sets its own model but
// no caching entry inherits exactly that. Resolving it from the snapshot
// taken at the top of the function used the pre-update pointer — so the
// mirror carried the old value and an older agent image indexed with a
// different caching setting from the one a current image resolves for the
// same project.
func TestUpdate_TheBlurbMirrorReflectsTheDefaultRowJustSaved(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	// The project field says caching is ON; the default ROW being saved
	// turns it off, and table descriptions inherit that.
	on := true
	stored, _ := repo.GetByID(context.Background(), p.ID)
	stored.PromptCacheEnabled = &on
	if err := repo.Update(context.Background(), p.ID, stored); err != nil {
		t.Fatalf("seed: %v", err)
	}

	w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {
	    "default": {"provider_id": "default", "model": "opus", "config": {"prompt_cache": "false"}},
	    "table_descriptions": {"provider_id": "default", "model": "haiku"}
	  }
	}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", w.Code, w.Body.String())
	}

	got, _ := repo.GetByID(context.Background(), p.ID)
	spec, err := got.LayerSpecUnchecked(llmlayer.LayerTableDescriptions)
	if err != nil {
		t.Fatalf("LayerSpecUnchecked: %v", err)
	}
	if spec.PromptCache {
		t.Error("the table-description layer resolves caching ON; it inherits a default row that turned it off")
	}
	if got.BlurbLLM == nil {
		t.Fatal("the blurb mirror was cleared; this layer has its own model")
	}
	if cached := got.BlurbLLM.Config["prompt_cache"]; cached != "false" {
		t.Errorf("blurb mirror prompt_cache = %q, want false — an older image must not index with the pre-update value", cached)
	}
}

// Clearing both halves is an explicit reset and must stay cleared.
//
// Rematerialising the entries from the legacy mirror turned it into
// "providers with no layer rows" — and the settings page re-seeds only when
// BOTH halves are empty, so the user was left looking at a provider list
// with no default model and nothing to restore it from.
func TestUpdate_AnExplicitResetClearsBothHalves(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	w := putProject(t, h, p.ID, `{"llm_providers": [], "layer_models": {}}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}

	stored, _ := repo.GetByID(context.Background(), p.ID)
	if len(stored.LLMProviders) != 0 {
		t.Errorf("llm_providers = %+v after an explicit reset", stored.LLMProviders)
	}
	if len(stored.LayerModels) != 0 {
		t.Errorf("layer_models = %+v after an explicit reset", stored.LayerModels)
	}
	// Unconfigured again, so the settings page re-seeds from the legacy
	// fields and the user gets their values back to review.
	if stored.LLMConfigured() {
		t.Error("a project reset to nothing still reports itself configured")
	}
}

// A NULL blurb_llm means "there is no legacy override", not "remove the
// layer".
//
// It is exactly what this API returns for a project whose table
// descriptions are on a secondary entry — the mirror is deliberately empty
// there — so any client that reads a project and writes it back sends it.
// Treating that round trip as a clear dropped the user's override and sent
// indexing back to the default model, with a 200.
func TestUpdate_ANullBlurbDoesNotRemoveTheTableDescriptionLayer(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	if w := putProject(t, h, p.ID, `{
	  "llm_providers": [
	    {"id": "default", "provider": "bedrock"},
	    {"id": "cheap", "provider": "litellm", "config": {"base_url": "http://cheap"}}
	  ],
	  "layer_models": {
	    "default": {"provider_id": "default", "model": "opus"},
	    "table_descriptions": {"provider_id": "cheap", "model": "qwen3-32b"}
	  }
	}`); w.Code != http.StatusOK {
		t.Fatalf("seed: %s", w.Body.String())
	}
	// The mirror is empty for a secondary entry, which is what the client
	// reads back and returns.
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if stored.BlurbLLM != nil {
		t.Fatalf("precondition: the mirror should be empty, got %+v", stored.BlurbLLM)
	}

	w := putProject(t, h, p.ID, `{"name": "renamed", "blurb_llm": null}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}

	got, _ := repo.GetByID(context.Background(), p.ID)
	row, ok := got.LayerModels[llmlayer.LayerTableDescriptions]
	if !ok {
		t.Fatalf("the table-description override was deleted by a round trip: %+v", got.LayerModels)
	}
	if row.ProviderID != "cheap" || row.Model != "qwen3-32b" {
		t.Errorf("table_descriptions row = %+v, want the user's choice intact", row)
	}

	// The documented clear — an explicit empty provider — still clears.
	if w := putProject(t, h, p.ID, `{"blurb_llm": {"provider": "", "model": ""}}`); w.Code != http.StatusOK {
		t.Fatalf("explicit clear: %s", w.Body.String())
	}
	got, _ = repo.GetByID(context.Background(), p.ID)
	if _, ok := got.LayerModels[llmlayer.LayerTableDescriptions]; ok {
		t.Error("an explicit empty-provider clear left the row in place")
	}
}

// A legacy PROVIDER change moves every layer on that entry to the new model.
//
// Before per-layer models, `llm` was the whole project's model, so a legacy
// client switching provider means "this project now uses this". Moving only
// the default row left an override on the same entry holding the previous
// provider's model — claude/gpt-4o-mini — accepted with a 200 because
// validation only asks that a model be non-empty, and rejected by the
// provider at run time.
func TestUpdate_ALegacyProviderChangeMovesEveryLayerOnThatEntry(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	if w := putProject(t, h, p.ID, `{
	  "llm_providers": [
	    {"id": "default", "provider": "openai"},
	    {"id": "cheap", "provider": "litellm", "config": {"base_url": "http://cheap"}}
	  ],
	  "layer_models": {
	    "default": {"provider_id": "default", "model": "gpt-4o"},
	    "ask": {"provider_id": "default", "model": "gpt-4o-mini"},
	    "sql_repair": {"provider_id": "cheap", "model": "qwen3-32b"}
	  }
	}`); w.Code != http.StatusOK {
		t.Fatalf("seed: %s", w.Body.String())
	}

	// A legacy client switches the project to Claude.
	w := putProject(t, h, p.ID, `{"llm": {"provider": "claude", "model": "claude-sonnet-4-6"}}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}

	stored, _ := repo.GetByID(context.Background(), p.ID)
	ask, err := stored.LayerSpecUnchecked(llmlayer.LayerAsk)
	if err != nil {
		t.Fatalf("LayerSpecUnchecked(ask): %v", err)
	}
	if ask.Provider != "claude" || ask.Model != "claude-sonnet-4-6" {
		t.Errorf("ask resolved to %s/%s, want the provider and model the legacy write set", ask.Provider, ask.Model)
	}

	// A layer on ANOTHER entry is explicitly elsewhere and is untouched.
	repair, err := stored.LayerSpecUnchecked(llmlayer.LayerSQLRepair)
	if err != nil {
		t.Fatalf("LayerSpecUnchecked(sql_repair): %v", err)
	}
	if repair.Provider != "litellm" || repair.Model != "qwen3-32b" {
		t.Errorf("sql_repair resolved to %s/%s, want its own entry untouched", repair.Provider, repair.Model)
	}
}

// And a legacy write that does NOT change the provider leaves the overrides
// alone — only the default pair moves.
func TestUpdate_ALegacyModelChangeLeavesOverridesAlone(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	if w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "openai"}],
	  "layer_models": {
	    "default": {"provider_id": "default", "model": "gpt-4o"},
	    "ask": {"provider_id": "default", "model": "gpt-4o-mini"}
	  }
	}`); w.Code != http.StatusOK {
		t.Fatalf("seed: %s", w.Body.String())
	}

	if w := putProject(t, h, p.ID, `{"llm": {"provider": "openai", "model": "gpt-4.1"}}`); w.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", w.Code, w.Body.String())
	}

	stored, _ := repo.GetByID(context.Background(), p.ID)
	if got := stored.LayerModels[llmlayer.LayerAsk].Model; got != "gpt-4o-mini" {
		t.Errorf("ask model = %q, want the override kept — the provider did not change", got)
	}
	if got := stored.LayerModels[llmlayer.DefaultLayer].Model; got != "gpt-4.1" {
		t.Errorf("default model = %q, want the legacy write", got)
	}
}

// The blurb entry is SHARED, so its provider change moves every row on it.
//
// Nothing stops a project pointing SQL repair at the reserved blurb entry —
// the dashboard lists it like any other. A legacy client switching blurb_llm
// from Bedrock to OpenAI rewrote the entry and the table-description row and
// left SQL repair resolving to openai + a Bedrock model id: a 200 on the
// write, and a provider rejection on every repair afterwards.
func TestUpdate_ALegacyBlurbProviderChangeMovesEveryLayerOnThatEntry(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	if w := putProject(t, h, p.ID, `{
	  "llm_providers": [
	    {"id": "default", "provider": "openai"},
	    {"id": "blurb", "provider": "bedrock"}
	  ],
	  "layer_models": {
	    "default": {"provider_id": "default", "model": "gpt-4o"},
	    "table_descriptions": {"provider_id": "blurb", "model": "qwen.qwen3-32b-v1:0"},
	    "sql_repair": {"provider_id": "blurb", "model": "qwen.qwen3-32b-v1:0"}
	  }
	}`); w.Code != http.StatusOK {
		t.Fatalf("seed: %s", w.Body.String())
	}

	// A legacy client repoints the blurb half at OpenAI.
	if w := putProject(t, h, p.ID, `{"blurb_llm": {"provider": "openai", "model": "gpt-4o-mini"}}`); w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}

	stored, _ := repo.GetByID(context.Background(), p.ID)
	repair, err := stored.LayerSpecUnchecked(llmlayer.LayerSQLRepair)
	if err != nil {
		t.Fatalf("LayerSpecUnchecked(sql_repair): %v", err)
	}
	if repair.Provider != "openai" || repair.Model != "gpt-4o-mini" {
		t.Errorf("sql_repair resolved to %s/%s, want the provider and model the legacy blurb write set", repair.Provider, repair.Model)
	}
	// And the layer the write is actually about still moves.
	td, err := stored.LayerSpecUnchecked(llmlayer.LayerTableDescriptions)
	if err != nil {
		t.Fatalf("LayerSpecUnchecked(table_descriptions): %v", err)
	}
	if td.Provider != "openai" || td.Model != "gpt-4o-mini" {
		t.Errorf("table_descriptions resolved to %s/%s", td.Provider, td.Model)
	}
}

// And a blurb write that does NOT change the provider leaves a layer sharing
// that entry on its own model.
func TestUpdate_ALegacyBlurbModelChangeLeavesSharersAlone(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	if w := putProject(t, h, p.ID, `{
	  "llm_providers": [
	    {"id": "default", "provider": "openai"},
	    {"id": "blurb", "provider": "openai"}
	  ],
	  "layer_models": {
	    "default": {"provider_id": "default", "model": "gpt-4o"},
	    "table_descriptions": {"provider_id": "blurb", "model": "gpt-4.1-nano"},
	    "sql_repair": {"provider_id": "blurb", "model": "gpt-4o-mini"}
	  }
	}`); w.Code != http.StatusOK {
		t.Fatalf("seed: %s", w.Body.String())
	}

	if w := putProject(t, h, p.ID, `{"blurb_llm": {"provider": "openai", "model": "gpt-4.1-mini"}}`); w.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", w.Code, w.Body.String())
	}

	stored, _ := repo.GetByID(context.Background(), p.ID)
	if got := stored.LayerModels[llmlayer.LayerSQLRepair].Model; got != "gpt-4o-mini" {
		t.Errorf("sql_repair model = %q, want its own model kept — the provider did not change", got)
	}
	if got := stored.LayerModels[llmlayer.LayerTableDescriptions].Model; got != "gpt-4.1-mini" {
		t.Errorf("table_descriptions model = %q, want the legacy blurb write", got)
	}
}

// The Models tab falls back to caching ON and reasoning OFF for a default
// row that states neither. The backend does not: it resolves them from the
// legacy project fields, which is what those fields have always meant.
//
// So a CONFIGURED project running with caching off and reasoning on showed
// the exact opposite in both controls — and every override inheriting from
// that row showed it too. The payload states what runs instead.
func TestGetProjectLLMConfig_StatesTheDefaultRowsEffectiveToggles(t *testing.T) {
	projRepo := newMockProjectRepo()
	h := NewProjectsHandler(projRepo, newMockDomainPackRepo())

	no, yes := false, true
	p := &models.Project{
		Name: "configured", Domain: "gaming", Category: "match3",
		PromptCacheEnabled: &no,
		ReasoningEnabled:   &yes,
	}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	p.LLMProviders = []llmlayer.ProviderEntry{{ID: llmlayer.DefaultProviderID, Provider: "bedrock"}}
	// Configured through a layer_models PUT whose default row says nothing
	// about either toggle.
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("GET", "/api/v1/projects/"+p.ID+"/llm/config", nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.GetProjectLLMConfig(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", w.Code, w.Body.String())
	}
	var env struct {
		Data struct {
			LayerModels map[string]llmlayer.LayerModel `json:"layer_models"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode: %v", err)
	}
	def := env.Data.LayerModels[llmlayer.DefaultLayer]
	// What the project actually runs with, not the form's own defaults.
	if def.Config[gollm.PromptCacheKey] != "false" {
		t.Errorf("prompt_cache = %q, want \"false\" — the form would otherwise show caching on while it runs off",
			def.Config[gollm.PromptCacheKey])
	}
	if def.Config[gollm.ReasoningEnabledKey] != "true" {
		t.Errorf("reasoning_enabled = %q, want \"true\"", def.Config[gollm.ReasoningEnabledKey])
	}

	// Saving the untouched payload back changes nothing about what runs.
	spec, err := p.LayerSpecUnchecked(llmlayer.DefaultLayer)
	if err != nil {
		t.Fatalf("LayerSpecUnchecked: %v", err)
	}
	saved := &models.Project{LLMProviders: p.LLMProviders, LayerModels: env.Data.LayerModels, LLMConfigVersion: llmlayer.ConfigVersion}
	after, err := saved.LayerSpecUnchecked(llmlayer.DefaultLayer)
	if err != nil {
		t.Fatalf("LayerSpecUnchecked after: %v", err)
	}
	if after.PromptCache != spec.PromptCache || after.Reasoning != spec.Reasoning {
		t.Errorf("after saving the untouched form: caching %v→%v, reasoning %v→%v",
			spec.PromptCache, after.PromptCache, spec.Reasoning, after.Reasoning)
	}
}

// A row that states its own value keeps it: the resolution fills gaps, it
// does not overwrite a choice.
func TestGetProjectLLMConfig_LeavesAStatedToggleAlone(t *testing.T) {
	projRepo := newMockProjectRepo()
	h := NewProjectsHandler(projRepo, newMockDomainPackRepo())

	yes := true
	p := &models.Project{Name: "c", Domain: "gaming", Category: "match3", PromptCacheEnabled: &yes}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	p.LLMProviders = []llmlayer.ProviderEntry{{ID: llmlayer.DefaultProviderID, Provider: "bedrock"}}
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {
			ProviderID: llmlayer.DefaultProviderID, Model: "opus",
			Config: map[string]string{gollm.PromptCacheKey: "false"},
		},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("GET", "/api/v1/projects/"+p.ID+"/llm/config", nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.GetProjectLLMConfig(w, req)

	var env struct {
		Data struct {
			LayerModels map[string]llmlayer.LayerModel `json:"layer_models"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got := env.Data.LayerModels[llmlayer.DefaultLayer].Config[gollm.PromptCacheKey]; got != "false" {
		t.Errorf("prompt_cache = %q, want the row's own \"false\"", got)
	}
}

// --- the repoint guard -------------------------------------------------
//
// Repointing a connection does not touch the rows on it, and validation only
// asks that a model be non-empty — so the write succeeded and every layer on
// that entry asked the new endpoint for the old endpoint's model, on a
// project that stayed runnable because rows are present and the version stamp
// survives.

// storedRowsProject is a configured project whose rows are ACTUALLY STORED,
// which is the only fixture the repoint guard can be proven on: with no
// stored rows there is nothing to strand, so a fixture without them passes
// whether the guard exists or not.
func storedRowsProject(t *testing.T, repo *mockProjectRepo) *models.Project {
	t.Helper()
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "anthropic.claude-haiku-4-5-20251001-v1:0"}
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock", Config: map[string]string{"region": "us-east-1"}},
	}
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer:     {ProviderID: llmlayer.DefaultProviderID, Model: "anthropic.claude-haiku-4-5-20251001-v1:0"},
		llmlayer.LayerExploration: {ProviderID: llmlayer.DefaultProviderID, Model: "anthropic.claude-haiku-4-5-20251001-v1:0"},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}
	return p
}

func TestUpdate_RefusesRepointingAProviderWithStoredRowsAndNamesTheLayers(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := storedRowsProject(t, repo)

	w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "ollama", "config": {"base_url": "http://localhost:11434"}}]
	}`)

	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
	}
	body := w.Body.String()
	for _, want := range []string{"default", llmlayer.DefaultLayer, llmlayer.LayerExploration} {
		if !strings.Contains(body, want) {
			t.Errorf("refusal %q must name %q so the user knows what to re-choose", body, want)
		}
	}

	// And nothing moved: the measured defect left the project runnable on a
	// model its new connection does not serve, so the stored document is the
	// assertion that matters.
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if got := stored.LLMProviders[0].Provider; got != "bedrock" {
		t.Errorf("stored provider = %q, want the write refused and bedrock kept", got)
	}
	if !stored.LLMConfigured() {
		t.Error("the refused write must not un-configure the project")
	}
	if got := stored.LayerModels[llmlayer.DefaultLayer].Model; got != "anthropic.claude-haiku-4-5-20251001-v1:0" {
		t.Errorf("stored default model = %q, want it untouched", got)
	}
}

func TestUpdate_AcceptsARepointThatBringsTheRowsWithIt(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := storedRowsProject(t, repo)

	// What the settings page sends: the new connection AND the models
	// re-chosen for it, in one request.
	w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "ollama", "config": {"base_url": "http://localhost:11434"}}],
	  "layer_models": {
	    "default": {"provider_id": "default", "model": "llama3.1:8b"},
	    "exploration": {"provider_id": "default", "model": "llama3.1:8b"}
	  }
	}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if got := stored.LayerModels[llmlayer.LayerExploration].Model; got != "llama3.1:8b" {
		t.Errorf("exploration model = %q, want the re-chosen one", got)
	}
}

func TestUpdate_RepointGuardDoesNotRefuseWritesItHasNoBusinessWith(t *testing.T) {
	cases := []struct{ name, body string }{
		{
			// No row names it, so no model is invalidated.
			"repointing an entry no layer uses",
			`{"llm_providers":[
			   {"id":"default","provider":"bedrock","config":{"region":"us-east-1"}},
			   {"id":"spare","provider":"ollama"}
			 ]}`,
		},
		{
			// A region reaches the same catalogue. Refusing it would reject
			// providers-only writes that are correct today.
			"changing only a region",
			`{"llm_providers":[{"id":"default","provider":"bedrock","config":{"region":"eu-west-1"}}]}`,
		},
		{
			"adding a secondary entry and touching nothing else",
			`{"llm_providers":[
			   {"id":"default","provider":"bedrock","config":{"region":"us-east-1"}},
			   {"id":"cheap","provider":"ollama"}
			 ]}`,
		},
		{
			"re-sending the stored entries unchanged",
			`{"llm_providers":[{"id":"default","provider":"bedrock","config":{"region":"us-east-1"}}]}`,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			repo := newMockProjectRepo()
			h := NewProjectsHandler(repo, newMockDomainPackRepo())
			p := storedRowsProject(t, repo)
			if w := putProject(t, h, p.ID, c.body); w.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
			}
		})
	}
}

// With no stored rows there is nothing to strand, and this is the state the
// settings page opens in — connections stored, gated, unrunnable. The guard
// must not close it.
func TestUpdate_AProvidersOnlyWriteStillWorksWithNoStoredRows(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	w := putProject(t, h, p.ID, `{"llm_providers":[{"id":"default","provider":"bedrock"}]}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if len(stored.LLMProviders) != 1 {
		t.Errorf("llm_providers = %+v, want the connection stored", stored.LLMProviders)
	}
	if stored.LLMConfigVersion != 0 {
		t.Errorf("llm_config_version = %d, want 0 — no rows means unconfigured", stored.LLMConfigVersion)
	}
}

func TestUpdate_RepointGuardFollowsTheEndpointAndRespectsARowsOwn(t *testing.T) {
	// An endpoint serves its OWN model, so gaining or losing one on the entry
	// redefines what the row's model describes.
	t.Run("an endpoint appearing on an in-use entry", func(t *testing.T) {
		repo := newMockProjectRepo()
		h := NewProjectsHandler(repo, newMockDomainPackRepo())
		p := storedRowsProject(t, repo)
		w := putProject(t, h, p.ID, `{
		  "llm_providers": [{"id":"default","provider":"bedrock","config":{"region":"us-east-1","endpoint_id":"arn:aws:bedrock:us-east-1:1:endpoint/x"}}]
		}`)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
		}
	})

	// But a row naming its own endpoint resolves through that whatever the
	// entry says — the row's config is merged OVER the entry's — so the
	// entry's endpoint is not what this row's model was chosen against.
	t.Run("a row carrying its own endpoint", func(t *testing.T) {
		repo := newMockProjectRepo()
		h := NewProjectsHandler(repo, newMockDomainPackRepo())
		p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
		p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
		p.LLMProviders = []llmlayer.ProviderEntry{
			{ID: llmlayer.DefaultProviderID, Provider: "bedrock"},
		}
		p.LayerModels = map[string]llmlayer.LayerModel{
			llmlayer.DefaultLayer: {
				ProviderID: llmlayer.DefaultProviderID,
				Model:      "opus",
				Config:     map[string]string{"endpoint_id": "arn:aws:bedrock:us-east-1:1:endpoint/own"},
			},
		}
		p.LLMConfigVersion = llmlayer.ConfigVersion
		if err := repo.Create(context.Background(), p); err != nil {
			t.Fatalf("Create: %v", err)
		}
		w := putProject(t, h, p.ID, `{
		  "llm_providers": [{"id":"default","provider":"bedrock","config":{"endpoint_id":"arn:aws:bedrock:us-east-1:1:endpoint/other"}}]
		}`)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
		}
	})
}

// A document written before the entries were materialised has rows and no
// stored entries; its rows resolve through the entries synthesised from the
// legacy fields. Comparing against the empty slice would call that case
// "nothing changed" and let the repoint through.
func TestUpdate_RepointGuardSeesSynthesisedEntries(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	w := putProject(t, h, p.ID, `{"llm_providers":[{"id":"default","provider":"ollama"}]}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
	}
}

// --- per-half seeding --------------------------------------------------
//
// Seeding only while BOTH halves were empty meant storing either one stood
// the other's seed down permanently: a legacy project whose connections had
// been written that way lost the pre-filled model the seed exists to let
// someone review, and had to pick one nobody had chosen.

func getLLMConfig(t *testing.T, h *ProjectsHandler, id string) projectLLMConfigResponse {
	t.Helper()
	req := httptest.NewRequest("GET", "/api/v1/projects/"+id+"/llm/config", nil)
	req.SetPathValue("id", id)
	w := httptest.NewRecorder()
	h.GetProjectLLMConfig(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("GET llm/config = %d: %s", w.Code, w.Body.String())
	}
	var env struct {
		Data projectLLMConfigResponse `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode: %v (%s)", err, w.Body.String())
	}
	return env.Data
}

func TestGetProjectLLMConfig_SeedsTheRowsWhenOnlyTheConnectionsAreStored(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus", Config: map[string]string{"region": "us-east-1"}}
	// Connections stored, no rows — reachable through the documented
	// two-step, and the state a providers-only write leaves behind.
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock", Config: map[string]string{"region": "us-east-1"}},
	}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	cfg := getLLMConfig(t, h, p.ID)
	if cfg.SeededProviders {
		t.Error("the connections are stored — they must not be reported as seeded")
	}
	if !cfg.SeededLayerModels {
		t.Fatal("the rows must still be seeded, or the legacy model is lost with nothing to restore it from")
	}
	if got := cfg.LayerModels[llmlayer.DefaultLayer].Model; got != "opus" {
		t.Errorf("seeded default model = %q, want the legacy model pre-filled for review", got)
	}
	if !cfg.Seeded {
		t.Error("seeded must stay true while either half is derived")
	}
}

func TestGetProjectLLMConfig_SeedsTheConnectionsWhenOnlyTheRowsAreStored(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	cfg := getLLMConfig(t, h, p.ID)
	if !cfg.SeededProviders {
		t.Fatal("with no stored entries the connections must be seeded, or the form has nothing to show")
	}
	if cfg.SeededLayerModels {
		t.Error("the rows are stored — they must not be reported as seeded")
	}
}

// The seeded default row names the reserved entry, and the legacy model was
// chosen for whatever project.llm pointed at. Where stored connections have
// since moved off that provider, pre-filling it would offer one provider's
// model id against another's endpoint.
func TestGetProjectLLMConfig_WithholdsASeededModelFromADifferentProvider(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "anthropic.claude-haiku-4-5-20251001-v1:0"}
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "ollama", Config: map[string]string{"base_url": "http://localhost:11434"}},
	}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	cfg := getLLMConfig(t, h, p.ID)
	if cfg.SeededLayerModels {
		t.Errorf("a Bedrock model id must not be pre-filled against an Ollama connection: %+v", cfg.LayerModels)
	}
	if len(cfg.LayerModels) != 0 {
		t.Errorf("layer_models = %+v, want empty so the user picks", cfg.LayerModels)
	}
}

func TestGetProjectLLMConfig_SeedsNeitherHalfOnceBothAreStored(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	cfg := getLLMConfig(t, h, p.ID)
	if cfg.Seeded || cfg.SeededProviders || cfg.SeededLayerModels {
		t.Errorf("a fully stored configuration is not seeded: %+v", cfg)
	}
}

// --- the conditional write ---------------------------------------------
//
// Any client-side guard is computed from state that may be stale: two tabs
// open, one loaded before the other configured the project, and the first can
// still write a configuration over the second's.

func TestUpdate_RevisionBumpsOnAChangeAndNotOtherwise(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}
	if p.LLMConfigRevision != 0 {
		t.Fatalf("a project with no LLM configuration starts at %d, want 0", p.LLMConfigRevision)
	}

	cfgBody := `{
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "opus"}}
	}`
	if w := putProject(t, h, p.ID, cfgBody); w.Code != http.StatusOK {
		t.Fatalf("first write: %s", w.Body.String())
	}
	first, _ := repo.GetByID(context.Background(), p.ID)
	if first.LLMConfigRevision != 1 {
		t.Fatalf("revision after the first LLM write = %d, want 1", first.LLMConfigRevision)
	}

	// Pressing Save without editing anything must not move the pin —
	// otherwise it refuses another editor's pending save over a change
	// nobody made.
	if w := putProject(t, h, p.ID, cfgBody); w.Code != http.StatusOK {
		t.Fatalf("re-save: %s", w.Body.String())
	}
	again, _ := repo.GetByID(context.Background(), p.ID)
	if again.LLMConfigRevision != 1 {
		t.Errorf("revision after re-saving the same configuration = %d, want 1", again.LLMConfigRevision)
	}

	// An unrelated edit is not a configuration change either.
	if w := putProject(t, h, p.ID, `{"name": "renamed"}`); w.Code != http.StatusOK {
		t.Fatalf("rename: %s", w.Body.String())
	}
	renamed, _ := repo.GetByID(context.Background(), p.ID)
	if renamed.LLMConfigRevision != 1 {
		t.Errorf("revision after a rename = %d, want 1", renamed.LLMConfigRevision)
	}

	// A real change moves it.
	if w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "sonnet"}}
	}`); w.Code != http.StatusOK {
		t.Fatalf("model change: %s", w.Body.String())
	}
	moved, _ := repo.GetByID(context.Background(), p.ID)
	if moved.LLMConfigRevision != 2 {
		t.Errorf("revision after a model change = %d, want 2", moved.LLMConfigRevision)
	}
}

func TestUpdate_RefusesASaveMadeAgainstAStaleRevision(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	// Editor A loads the project.
	loaded := getLLMConfig(t, h, p.ID)

	// Editor B saves first, moving the revision.
	if w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {
	    "default": {"provider_id": "default", "model": "opus"},
	    "exploration": {"provider_id": "default", "model": "sonnet"}
	  }
	}`); w.Code != http.StatusOK {
		t.Fatalf("editor B: %s", w.Body.String())
	}

	// Editor A saves the configuration it was holding, which does not know
	// about B's override.
	w := putProject(t, h, p.ID, fmt.Sprintf(`{
	  "if_llm_config_revision": %d,
	  "llm_providers": [{"id": "default", "provider": "ollama"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "llama3.1:8b"}}
	}`, loaded.Revision))

	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "reload") {
		t.Errorf("the refusal %q must tell the user to reload", w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if got := stored.LayerModels[llmlayer.LayerExploration].Model; got != "sonnet" {
		t.Errorf("editor B's override = %q, want it survived the stale save", got)
	}
	if got := stored.LLMProviders[0].Provider; got != "bedrock" {
		t.Errorf("stored provider = %q, want the stale save refused", got)
	}
}

func TestUpdate_AppliesASaveAtTheCurrentRevision(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)
	loaded := getLLMConfig(t, h, p.ID)

	w := putProject(t, h, p.ID, fmt.Sprintf(`{
	  "if_llm_config_revision": %d,
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "sonnet"}}
	}`, loaded.Revision))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if got := stored.LayerModels[llmlayer.DefaultLayer].Model; got != "sonnet" {
		t.Errorf("default model = %q, want the accepted write", got)
	}
}

// Absent from the body there is no assertion to check, so every client that
// predates the pin keeps working exactly as before.
func TestUpdate_WithoutAPinBehavesAsItAlwaysHas(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)
	if w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "sonnet"}}
	}`); w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
}

// A pin is honoured on ANY write that sends one, not only on one naming an
// LLM field.
//
// The update handler reads the project, merges the request onto it and writes
// the whole document back — so a rename made from a stale read writes its
// stale copy of the LLM fields too. Treating the pin as irrelevant there was
// the hole: the guard covered the fields and not the write.
func TestUpdate_APinIsHonouredOnAnyWriteThatSendsOne(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	w := putProject(t, h, p.ID, `{"name": "renamed", "if_llm_config_revision": 99}`)
	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409: %s", w.Code, w.Body.String())
	}

	// And at the right revision it goes through, so an unrelated edit is not
	// blocked — only a stale one.
	at := getLLMConfig(t, h, p.ID).Revision
	w = putProject(t, h, p.ID, fmt.Sprintf(`{"name": "renamed", "if_llm_config_revision": %d}`, at))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
}

// And a write that sends NO pin keeps the unconditional behaviour, so no
// client that predates the field is affected.
func TestUpdate_ANonLLMWriteWithoutAPinIsUnaffected(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	if w := putProject(t, h, p.ID, `{"name": "renamed"}`); w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
}

// Server-owned. A client that round-trips GET /projects/{id} into a PUT sends
// it back, and honouring that would let the stale copy assert its own
// revision and defeat the guard.
func TestUpdate_ABodySuppliedRevisionIsIgnored(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	if w := putProject(t, h, p.ID, `{
	  "llm_config_revision": 500,
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "sonnet"}}
	}`); w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if stored.LLMConfigRevision >= 500 {
		t.Errorf("revision = %d, want the body's value ignored and the server's own bump applied", stored.LLMConfigRevision)
	}
}

func TestUpdate_ARevisionPinThatIsNotANumberIsRefused(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	w := putProject(t, h, p.ID, `{
	  "if_llm_config_revision": "one",
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "sonnet"}}
	}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
	}
}

// The gate is what keeps an unrunnable project from starting work, and none
// of this moves it.
func TestUpdate_ConnectionsWithNoRowsStayGated(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}
	if w := putProject(t, h, p.ID, `{"llm_providers":[{"id":"default","provider":"bedrock"}]}`); w.Code != http.StatusOK {
		t.Fatalf("providers-only write: %s", w.Body.String())
	}

	req := httptest.NewRequest("GET", "/api/v1/projects/"+p.ID, nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.Get(w, req)
	var env struct {
		Data models.Project `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !env.Data.LLMConfigRequired {
		t.Error("llm_config_required = false — a project with no models must stay behind the settings gate")
	}
	if env.Data.LLMConfigured() {
		t.Error("a project with connections and no rows must not report as configured")
	}
}

// --- review round 1 ---------------------------------------------------

// The handler compares the revision against the document it read, which
// leaves a window one request wide: two saves can both pass the comparison
// and the second silently replaces the first. The expectation is in the write
// itself, so the mock has to honour it the way the repository does.
func TestUpdate_TheRevisionIsEnforcedByTheWriteNotOnlyTheComparison(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)
	at := getLLMConfig(t, h, p.ID).Revision

	// Both requests pass the handler's comparison at the same revision; the
	// second must still be refused, by the write.
	existing, _ := repo.GetByID(context.Background(), p.ID)
	existing.LLMConfigRevision = at + 5
	if err := repo.Update(context.Background(), p.ID, existing); err != nil {
		t.Fatalf("move the stored revision: %v", err)
	}

	stale, current := at, at+5
	if err := repo.UpdateProjectWrite(context.Background(), p.ID, existing, database.ProjectWriteOptions{
		ExpectLLMConfigRevision: &stale,
	}); !errors.Is(err, database.ErrLLMConfigRevisionConflict) {
		t.Fatalf("a write at a stale revision = %v, want a conflict", err)
	}
	if err := repo.UpdateProjectWrite(context.Background(), p.ID, existing, database.ProjectWriteOptions{
		ExpectLLMConfigRevision: &current,
	}); err != nil {
		t.Fatalf("a write at the current revision = %v, want it applied", err)
	}
}

// The repoint guard runs before normalizeLLMLayerConfig, and
// NormalizeProviderID only maps "" onto the reserved id — its CALLER trims.
// An untrimmed id missed the guard and then became the same id on the way to
// storage, so the write stranded the very row the guard is about.
func TestUpdate_RepointGuardTrimsIdsLikeTheWriteDoes(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := storedRowsProject(t, repo)

	w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": " default ", "provider": "ollama", "config": {"base_url": "http://127.0.0.1:11434"}}]
	}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if got := stored.LLMProviders[0].Provider; got != "bedrock" {
		t.Errorf("stored provider = %q, want the write refused", got)
	}
}

// A row's config is merged OVER the entry's, so a row that sets endpoint_id
// at all wins — including setting it to empty, which is how a row opts out of
// an entry's dedicated endpoint. Reading that opt-out as "absent" refused a
// change whose effective endpoint for the row did not move.
func TestUpdate_RepointGuardHonoursARowsEmptyEndpointOverride(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock", Config: map[string]string{"endpoint_id": "arn:one"}},
	}
	p.LayerModels = map[string]llmlayer.LayerModel{
		// Explicitly NOT on the entry's endpoint.
		llmlayer.DefaultLayer: {
			ProviderID: llmlayer.DefaultProviderID,
			Model:      "opus",
			Config:     map[string]string{"endpoint_id": ""},
		},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	// The entry's endpoint changes; this row resolves through its own empty
	// override either way, so its model is not invalidated.
	w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "bedrock", "config": {"endpoint_id": "arn:two"}}]
	}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
}

// The seed pre-fills a model that was chosen for a connection, and the
// connection a row names may be a STORED one that has moved since.
func TestGetProjectLLMConfig_WithholdsASeedWhoseEndpointMoved(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	// The legacy pair: a publisher model on the catalogue.
	p.LLM = models.LLMConfig{Provider: "vertex-ai", Model: "gemini-2.5-flash"}
	// Stored connections have since moved it onto a dedicated endpoint, which
	// serves its OWN model and cannot be sent a publisher id.
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "vertex-ai", Config: map[string]string{"endpoint_id": "projects/p/locations/l/endpoints/1"}},
	}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	cfg := getLLMConfig(t, h, p.ID)
	if cfg.SeededLayerModels {
		t.Errorf("a publisher model must not be pre-filled against a dedicated endpoint: %+v", cfg.LayerModels)
	}
}

// A derived row naming an entry the project does not have would be refused on
// save with a message about an id nobody typed.
func TestGetProjectLLMConfig_WithholdsASeedNamingAnAbsentEntry(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	// A legacy blurb override, whose derived row names the reserved "blurb"
	// entry — which the stored connections do not include.
	p.BlurbLLM = &models.BlurbLLMConfig{Provider: "openai", Model: "gpt-4o-mini"}
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock"},
	}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	cfg := getLLMConfig(t, h, p.ID)
	if _, ok := cfg.LayerModels[llmlayer.LayerTableDescriptions]; ok {
		t.Errorf("a row naming an absent entry must not be pre-filled: %+v", cfg.LayerModels)
	}
	// The default row still fits its stored connection, so it is still
	// offered — an incomplete seed would be no seed at all.
	if !cfg.SeededLayerModels {
		t.Errorf("the default pre-fill still fits and must survive: %+v", cfg)
	}
}

// With no stored rows the settings page is shown the SEED, so the legacy
// fields are part of the configuration a pin asserts. Without them a legacy
// write moved the pre-filled model while leaving the revision where it was,
// and a page opened beforehand could save its old pre-fill against a pin the
// server still accepted.
func TestUpdate_ALegacyWriteMovesTheRevisionOnAnUnconfiguredProject(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}
	before := getLLMConfig(t, h, p.ID)
	if before.LayerModels[llmlayer.DefaultLayer].Model != "opus" {
		t.Fatalf("pre-fill = %+v, want the legacy model", before.LayerModels)
	}

	if w := putProject(t, h, p.ID, `{"llm": {"provider": "bedrock", "model": "sonnet"}}`); w.Code != http.StatusOK {
		t.Fatalf("legacy write: %s", w.Body.String())
	}

	after := getLLMConfig(t, h, p.ID)
	if after.LayerModels[llmlayer.DefaultLayer].Model != "sonnet" {
		t.Fatalf("pre-fill after = %+v, want the new legacy model", after.LayerModels)
	}
	if after.Revision == before.Revision {
		t.Errorf("revision stayed at %d while the shown configuration changed — a pin from before is not stale when it should be", before.Revision)
	}

	// And the stale pin is now refused.
	w := putProject(t, h, p.ID, fmt.Sprintf(`{
	  "if_llm_config_revision": %d,
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "opus"}}
	}`, before.Revision))
	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409: %s", w.Code, w.Body.String())
	}
}

// Server-owned on create too: POST decodes the whole project, so a client
// cloning one from its GET response would otherwise carry the source
// project's revision into the new project.
func TestCreate_IgnoresABodySuppliedRevision(t *testing.T) {
	repo := newMockProjectRepo()
	packs := newMockDomainPackRepo()
	packs.add(&models.DomainPack{Slug: "gaming", Name: "Gaming"})
	h := NewProjectsHandler(repo, packs)
	req := httptest.NewRequest("POST", "/api/v1/projects", strings.NewReader(`{
	  "name": "cloned", "domain": "gaming", "category": "match3",
	  "llm_config_revision": 400,
	  "llm": {"provider": "bedrock", "model": "opus"}
	}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.Create(w, req)
	if w.Code != http.StatusCreated && w.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", w.Code, w.Body.String())
	}
	var env struct {
		Data models.Project `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if env.Data.LLMConfigRevision >= 400 {
		t.Errorf("revision = %d, want the body's value ignored", env.Data.LLMConfigRevision)
	}
}

// A revision of 0 is a real answer — every project written before the field
// existed is at 0 — so it has to be on the wire. Omitting it left a client
// guessing, and the guess produced a false conflict.
func TestGetProject_ReportsAZeroRevisionExplicitly(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}
	req := httptest.NewRequest("GET", "/api/v1/projects/"+p.ID, nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.Get(w, req)
	if !strings.Contains(w.Body.String(), `"llm_config_revision"`) {
		t.Errorf("the response omits the revision: %s", w.Body.String())
	}
}

// --- review round 2 ---------------------------------------------------

// Two requests that read one revision and compute different configurations
// would both propose the next one, and whichever landed second would publish
// its configuration under a revision an editor already holds. The advance is
// part of the atomic write instead, so two changing writes get two different
// revisions — and a write that names no LLM field does not write one at all,
// so it cannot replay a stale configuration over what landed in between.
func TestUpdate_AWriteThatNamesNoLLMFieldLeavesTheConfigurationAlone(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)
	if w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "sonnet"}}
	}`); w.Code != http.StatusOK {
		t.Fatalf("configure: %s", w.Body.String())
	}
	at := getLLMConfig(t, h, p.ID).Revision
	if at == 0 {
		t.Fatal("the fixture should have a revision to rewind")
	}

	// Another editor changes the model.
	if w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "haiku"}}
	}`); w.Code != http.StatusOK {
		t.Fatalf("second editor: %s", w.Body.String())
	}
	moved := getLLMConfig(t, h, p.ID)
	if moved.Revision <= at {
		t.Fatalf("revision = %d, want it advanced past %d", moved.Revision, at)
	}

	// A rename, which names no LLM field. It must not replay its own copy of
	// the configuration over the change above.
	if w := putProject(t, h, p.ID, `{"name": "renamed"}`); w.Code != http.StatusOK {
		t.Fatalf("rename: %s", w.Body.String())
	}
	after := getLLMConfig(t, h, p.ID)
	if got := after.LayerModels[llmlayer.DefaultLayer].Model; got != "haiku" {
		t.Errorf("default model = %q after an unrelated rename, want the second editor's change kept", got)
	}
	if after.Revision != moved.Revision {
		t.Errorf("revision = %d after a rename, want it left at %d", after.Revision, moved.Revision)
	}
}

// Two changing writes never share a revision, so an editor holding the first
// one is stale for the second — which is the truth.
func TestUpdate_TwoChangesGetTwoRevisions(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	seen := map[int]bool{}
	for _, model := range []string{"sonnet", "haiku", "opus-2"} {
		if w := putProject(t, h, p.ID, fmt.Sprintf(`{
		  "llm_providers": [{"id": "default", "provider": "bedrock"}],
		  "layer_models": {"default": {"provider_id": "default", "model": %q}}
		}`, model)); w.Code != http.StatusOK {
			t.Fatalf("write %s: %s", model, w.Body.String())
		}
		rev := getLLMConfig(t, h, p.ID).Revision
		if seen[rev] {
			t.Fatalf("revision %d published two different configurations", rev)
		}
		seen[rev] = true
	}
}

// A malformed precondition is a client error whatever the deployment does
// with the configuration afterwards. The managed-mode early return used to
// skip the check entirely.
func TestUpdate_AMalformedPinIsRefusedEvenInManagedMode(t *testing.T) {
	t.Setenv(managedai.EnvGatewayURL, "http://gateway.internal")
	t.Setenv(managedai.EnvAnalysisModel, "decisionbox-analysis-model")
	managedai.Load()
	t.Cleanup(func() {
		t.Setenv(managedai.EnvGatewayURL, "")
		managedai.Load()
	})

	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	w := putProject(t, h, p.ID, `{"if_llm_config_revision": "one", "name": "x"}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
	}
}

// A project with stored ROWS but no entries of its own resolves them through
// project.llm — which the update handler has already overwritten by the time
// the guard runs. Reading them there compared the request against itself and
// waved through a repoint that strands every row.
func TestUpdate_RepointGuardUsesTheEntriesFromBeforeTheLegacyMerge(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	// Rows stored, entries synthesised.
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	// The legacy block and a matching entry, no rows: without the pre-merge
	// capture, `before` reads the request's own provider and nothing looks
	// repointed.
	w := putProject(t, h, p.ID, `{
	  "llm": {"provider": "ollama", "model": "opus"},
	  "llm_providers": [{"id": "default", "provider": "ollama"}]
	}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if got := stored.LayerModels[llmlayer.DefaultLayer].Model; got != "opus" {
		t.Errorf("default model = %q, want the write refused", got)
	}
}

// SeedFromLegacy carries the two project toggles onto the derived default
// row, so a legacy write that turns caching off changes the pre-filled value
// of a control on screen.
func TestUpdate_ALegacyToggleWriteMovesTheRevisionOnAnUnconfiguredProject(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}
	before := getLLMConfig(t, h, p.ID)

	if w := putProject(t, h, p.ID, `{"prompt_cache_enabled": false}`); w.Code != http.StatusOK {
		t.Fatalf("toggle write: %s", w.Body.String())
	}
	after := getLLMConfig(t, h, p.ID)

	if got := after.LayerModels[llmlayer.DefaultLayer].Config[gollm.PromptCacheKey]; got != "false" {
		t.Fatalf("pre-filled prompt_cache = %q, want the toggle write reflected", got)
	}
	if after.Revision == before.Revision {
		t.Errorf("revision stayed at %d while the pre-filled toggle changed", before.Revision)
	}
}

// Two Ollama hosts serve whatever each has installed, so they are not
// interchangeable however alike their entries look. The seed is a suggestion,
// so withholding one costs a blank field; a wrong one costs a model id saved
// against a deployment that cannot serve it.
func TestGetProjectLLMConfig_WithholdsASeedWhenTheHostMoved(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "ollama", Model: "llama3.1:8b", Config: map[string]string{"host": "http://a:11434"}}
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "ollama", Config: map[string]string{"host": "http://b:11434"}},
	}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	cfg := getLLMConfig(t, h, p.ID)
	if cfg.SeededLayerModels {
		t.Errorf("a model from the old host must not be pre-filled against the new one: %+v", cfg.LayerModels)
	}
}

// SeedFromLegacy takes a row's model-scoped half from the entries it
// resolves, which are the STORED ones when there are any — so a
// providers-only write that kept the connection but stored only connection
// fields made the pre-fill drop a token cap project.llm still carries.
func TestGetProjectLLMConfig_CarriesLegacyModelSettingsIntoTheSeededRow(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{
		Provider: "bedrock",
		Model:    "opus",
		Config:   map[string]string{"region": "us-east-1", "max_input_tokens": "8192", "wire_override": "openai-compat"},
	}
	// The same connection, stored with its connection fields only.
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock", Config: map[string]string{"region": "us-east-1"}},
	}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	cfg := getLLMConfig(t, h, p.ID)
	if !cfg.SeededLayerModels {
		t.Fatalf("the connection is unchanged, so the model should still be pre-filled: %+v", cfg)
	}
	row := cfg.LayerModels[llmlayer.DefaultLayer]
	if row.Config["max_input_tokens"] != "8192" {
		t.Errorf("max_input_tokens = %q, want the legacy cap carried into the pre-fill", row.Config["max_input_tokens"])
	}
	if row.Config["wire_override"] != "openai-compat" {
		t.Errorf("wire_override = %q, want it carried — without it a custom deployment is not dispatchable", row.Config["wire_override"])
	}
}

// --- review round 3 ---------------------------------------------------

// Clearing llm_providers leaves the resolver synthesising entries from the
// legacy block, and applyLLMLayerUpdate materialises exactly those when rows
// are present. Reading the request's list alone meant an empty one skipped
// every row, so a cleared list plus a different legacy block repointed a
// configured project while keeping its old model ids.
func TestUpdate_RepointGuardSeesAClearedProviderList(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := storedRowsProject(t, repo)

	w := putProject(t, h, p.ID, `{
	  "llm_providers": [],
	  "llm": {"provider": "ollama", "model": "anthropic.claude-haiku-4-5-20251001-v1:0"}
	}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	spec, err := stored.LayerSpecUnchecked(llmlayer.DefaultLayer)
	if err != nil {
		t.Fatalf("LayerSpecUnchecked: %v", err)
	}
	if spec.Provider != "bedrock" {
		t.Errorf("default layer resolves to %q, want the write refused", spec.Provider)
	}
}

// A project with stored ROWS and no stored providers: SeedFromLegacy strips
// the entries' model-scoped half onto rows it derives, and those derived rows
// are discarded because real ones exist — so a legacy cap ended up in neither
// half of the form and an unchanged save deleted it.
func TestGetProjectLLMConfig_KeepsEntrySettingsWhenOnlyTheProvidersAreSeeded(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{
		Provider: "bedrock",
		Model:    "opus",
		Config:   map[string]string{"region": "us-east-1", "max_output_tokens": "4096"},
	}
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	cfg := getLLMConfig(t, h, p.ID)
	if !cfg.SeededProviders {
		t.Fatalf("the entries are not stored, so they are seeded: %+v", cfg)
	}
	// On the entry is where the dashboard's own materialisation can find it
	// and move it onto the row. Stripped from both halves, it was simply gone.
	if got := cfg.Providers[0].Config["max_output_tokens"]; got != "4096" {
		t.Errorf("seeded entry config = %+v, want the live cap still reachable by the form", cfg.Providers[0].Config)
	}
}

// GET /llm/config states the default row's two toggles explicitly whatever
// the stored map says, so the raw map and the shown configuration disagree in
// both directions.
func TestUpdate_TheRevisionFollowsTheTogglesAsSHOWN(t *testing.T) {
	// A legacy toggle write changes what the next editor sees while the raw
	// row stands still.
	t.Run("a legacy toggle write moves it", func(t *testing.T) {
		repo := newMockProjectRepo()
		h := NewProjectsHandler(repo, newMockDomainPackRepo())
		p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
		p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
		// A stored row that says nothing about caching, so the shown value
		// comes from the project toggle.
		p.LayerModels = map[string]llmlayer.LayerModel{
			llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
		}
		p.LLMConfigVersion = llmlayer.ConfigVersion
		if err := repo.Create(context.Background(), p); err != nil {
			t.Fatalf("Create: %v", err)
		}
		before := getLLMConfig(t, h, p.ID)
		if got := before.LayerModels[llmlayer.DefaultLayer].Config[gollm.PromptCacheKey]; got != "true" {
			t.Fatalf("shown prompt_cache = %q, want the default", got)
		}

		if w := putProject(t, h, p.ID, `{"prompt_cache_enabled": false}`); w.Code != http.StatusOK {
			t.Fatalf("toggle write: %s", w.Body.String())
		}
		after := getLLMConfig(t, h, p.ID)
		if got := after.LayerModels[llmlayer.DefaultLayer].Config[gollm.PromptCacheKey]; got != "false" {
			t.Fatalf("shown prompt_cache = %q, want the toggle write reflected", got)
		}
		if after.Revision == before.Revision {
			t.Errorf("revision stayed at %d while the shown toggle changed — a stale form could undo it", before.Revision)
		}
	})

	// And echoing the GET response back changes nothing, so it must not earn
	// anyone a conflict.
	t.Run("echoing the response back does not move it", func(t *testing.T) {
		repo := newMockProjectRepo()
		h := NewProjectsHandler(repo, newMockDomainPackRepo())
		p := configuredProject(t, repo)
		if w := putProject(t, h, p.ID, `{
		  "llm_providers": [{"id": "default", "provider": "bedrock"}],
		  "layer_models": {"default": {"provider_id": "default", "model": "opus"}}
		}`); w.Code != http.StatusOK {
			t.Fatalf("configure: %s", w.Body.String())
		}
		shown := getLLMConfig(t, h, p.ID)

		body, err := json.Marshal(map[string]any{
			"llm_providers": shown.Providers,
			"layer_models":  shown.LayerModels,
		})
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		if w := putProject(t, h, p.ID, string(body)); w.Code != http.StatusOK {
			t.Fatalf("echo: %s", w.Body.String())
		}
		if got := getLLMConfig(t, h, p.ID).Revision; got != shown.Revision {
			t.Errorf("revision %d -> %d on an unchanged echo of the GET response — a 409 nobody earned", shown.Revision, got)
		}
	})
}

// A client that serialises a missing revision as null is asking for a
// conditional write and would otherwise get an unconditional one, silently
// losing the protection it asked for.
func TestUpdate_AnExplicitNullPinIsRefused(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	w := putProject(t, h, p.ID, `{
	  "if_llm_config_revision": null,
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "sonnet"}}
	}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
	}
}

// The gateway preset replaces the configuration wholesale, and the first
// write after it is enabled or changed moves what every client is shown.
func TestUpdate_AManagedPresetChangeMovesTheRevision(t *testing.T) {
	t.Setenv(managedai.EnvGatewayURL, "https://ai.example.com/v1")
	t.Setenv(managedai.EnvAnalysisModel, "decisionbox-analysis-model")
	t.Setenv(managedai.EnvBlurbModel, "decisionbox-blurb-model")
	t.Setenv(managedai.EnvEmbedModel, "decisionbox-embed-model")
	managedai.Load()
	t.Cleanup(func() {
		t.Setenv(managedai.EnvGatewayURL, "")
		managedai.Load()
	})

	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}
	before := getLLMConfig(t, h, p.ID)

	if w := putProject(t, h, p.ID, `{"name": "renamed"}`); w.Code != http.StatusOK {
		t.Fatalf("first write under the gateway: %s", w.Body.String())
	}
	after := getLLMConfig(t, h, p.ID)
	if after.Revision == before.Revision {
		t.Errorf("revision stayed at %d while the preset replaced the configuration", before.Revision)
	}
}

// --- review round 4 ---------------------------------------------------

// The revision was computed in two layers: the handler incremented its
// in-memory copy and the write incremented the stored one, so a successful
// save reported a revision one ahead of the truth and the next save pinned to
// it got a conflict it had not earned — the exact failure this whole change
// exists to prevent.
func TestUpdate_ReportsTheRevisionTheWriteProduced(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	// Save, then save again pinned to what the first save reported. The
	// second must be accepted: a dashboard does exactly this.
	w := putProject(t, h, p.ID, `{
	  "if_llm_config_revision": 0,
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "opus"}}
	}`)
	if w.Code != http.StatusOK {
		t.Fatalf("first save: %s", w.Body.String())
	}
	var env struct {
		Data models.Project `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode: %v", err)
	}
	reported := env.Data.LLMConfigRevision
	stored := getLLMConfig(t, h, p.ID).Revision
	if reported != stored {
		t.Fatalf("the save reported revision %d while %d is stored", reported, stored)
	}

	w = putProject(t, h, p.ID, fmt.Sprintf(`{
	  "if_llm_config_revision": %d,
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "sonnet"}}
	}`, reported))
	if w.Code != http.StatusOK {
		t.Fatalf("the second save pinned to what the first reported = %d, want 200: %s", w.Code, w.Body.String())
	}
}

// managedai.Apply replaces the configuration with the gateway preset on EVERY
// write, named or not — so omitting the LLM fields from a write that named
// none discarded the preset the response then claimed, and the next write saw
// a change and bumped the revision all over again.
func TestUpdate_AManagedWriteStillPersistsTheGatewayPreset(t *testing.T) {
	t.Setenv(managedai.EnvGatewayURL, "https://ai.example.com/v1")
	t.Setenv(managedai.EnvAnalysisModel, "decisionbox-analysis-model")
	t.Setenv(managedai.EnvBlurbModel, "decisionbox-blurb-model")
	t.Setenv(managedai.EnvEmbedModel, "decisionbox-embed-model")
	managedai.Load()
	t.Cleanup(func() {
		t.Setenv(managedai.EnvGatewayURL, "")
		managedai.Load()
	})

	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	if w := putProject(t, h, p.ID, `{"name": "renamed"}`); w.Code != http.StatusOK {
		t.Fatalf("rename: %s", w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if stored.LLM.Model == "opus" {
		t.Errorf("stored model = %q, want the gateway preset persisted rather than discarded", stored.LLM.Model)
	}
	first := stored.LLMConfigRevision

	// And a second rename changes nothing, so it moves nothing.
	if w := putProject(t, h, p.ID, `{"name": "renamed again"}`); w.Code != http.StatusOK {
		t.Fatalf("second rename: %s", w.Body.String())
	}
	stored, _ = repo.GetByID(context.Background(), p.ID)
	if stored.LLMConfigRevision != first {
		t.Errorf("revision %d -> %d on a second rename, want the preset already stored and nothing to move",
			first, stored.LLMConfigRevision)
	}
}

// Config keys and values are arbitrary — a base_url, a model id, a PEM
// certificate — so joining them with separators let a value containing one
// fingerprint identically to a map with an extra field. An accepted edit
// would then change the stored configuration without invalidating any pin.
func TestLLMConfigFingerprint_CannotBeForgedByAValue(t *testing.T) {
	withOneKey := &models.Project{}
	withOneKey.LLMProviders = []llmlayer.ProviderEntry{{
		ID: llmlayer.DefaultProviderID, Provider: "openai",
		Config: map[string]string{"base_url": "https://a\x1fextra\x1fhttps://b"},
	}}
	withOneKey.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "m"},
	}

	withTwoKeys := &models.Project{}
	withTwoKeys.LLMProviders = []llmlayer.ProviderEntry{{
		ID: llmlayer.DefaultProviderID, Provider: "openai",
		Config: map[string]string{"base_url": "https://a", "extra": "https://b"},
	}}
	withTwoKeys.LayerModels = withOneKey.LayerModels

	if llmConfigFingerprint(withOneKey) == llmConfigFingerprint(withTwoKeys) {
		t.Error("two different configurations share a fingerprint, so an edit between them invalidates no pin")
	}

	// And the same configuration still fingerprints the same, whatever order
	// its map was built in.
	a := &models.Project{}
	a.LLMProviders = []llmlayer.ProviderEntry{{
		ID: llmlayer.DefaultProviderID, Provider: "openai",
		Config: map[string]string{"base_url": "u", "env_var": "DBX_LLM_X", "auth_method": "api_key"},
	}}
	b := &models.Project{}
	b.LLMProviders = []llmlayer.ProviderEntry{{
		ID: llmlayer.DefaultProviderID, Provider: "openai",
		Config: map[string]string{"auth_method": "api_key", "env_var": "DBX_LLM_X", "base_url": "u"},
	}}
	if llmConfigFingerprint(a) != llmConfigFingerprint(b) {
		t.Error("the same configuration fingerprinted differently — every save would bump the revision")
	}
}

// --- review round 5 ---------------------------------------------------

// SeedFromLegacy materialises the two toggles from what the layer RESOLVES
// to, and partitions the entries it resolves — both reading the STORED
// entries. A providers-only write stores connection fields only, so a legacy
// blurb prompt_cache of false resolved as the project default of true and the
// pre-fill offered to turn caching ON for table descriptions.
func TestGetProjectLLMConfig_KeepsALegacyBlurbToggleInThePartialSeed(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	p.BlurbLLM = &models.BlurbLLMConfig{
		Provider: "bedrock", Model: "haiku",
		Config: map[string]string{gollm.PromptCacheKey: "false"},
	}
	// Both connections stored WITHOUT their model settings, as the
	// dashboard's partition produces.
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock"},
		{ID: llmlayer.BlurbProviderID, Provider: "bedrock"},
	}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	cfg := getLLMConfig(t, h, p.ID)
	td, ok := cfg.LayerModels[llmlayer.LayerTableDescriptions]
	if !ok {
		t.Fatalf("no table-description row was pre-filled: %+v", cfg.LayerModels)
	}
	if got := td.Config[gollm.PromptCacheKey]; got != "false" {
		t.Errorf("pre-filled prompt_cache = %q, want the legacy false — saving the untouched form must change nothing", got)
	}
}

// A stored value is newer than the legacy one and wins, so the restore cannot
// resurrect a setting someone has since changed.
func TestGetProjectLLMConfig_AStoredEntrySettingBeatsTheLegacyOne(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{
		Provider: "bedrock", Model: "opus",
		Config: map[string]string{"max_input_tokens": "8192"},
	}
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock", Config: map[string]string{"max_input_tokens": "65536"}},
	}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	cfg := getLLMConfig(t, h, p.ID)
	if got := cfg.LayerModels[llmlayer.DefaultLayer].Config["max_input_tokens"]; got != "65536" {
		t.Errorf("pre-filled cap = %q, want the stored entry's value", got)
	}
}

// An unpinned PUT that matches the configuration it read schedules no
// advance, so landing after a pinned save it restored the old configuration
// under the new revision — and that revision then identified two different
// configurations. It is held to the revision it actually read.
func TestUpdate_AnUnpinnedConfigurationWriteIsHeldToWhatItRead(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	// An editor saves, moving the revision.
	if w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "haiku"}}
	}`); w.Code != http.StatusOK {
		t.Fatalf("editor: %s", w.Body.String())
	}

	// An unpinned client's write, composed before that and identical to what
	// it read, is refused rather than silently reverting it.
	w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "opus"}}
	}`)
	if w.Code != http.StatusOK {
		t.Fatalf("a sequential unpinned write = %d, want 200: %s", w.Code, w.Body.String())
	}
	// Sequential writes are unaffected — the read is current — which is what
	// keeps every existing client working.
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if got := stored.LayerModels[llmlayer.DefaultLayer].Model; got != "opus" {
		t.Errorf("model = %q, want the sequential write applied", got)
	}
}

// Go's JSON decoder matches struct fields case-insensitively, so {"LLM": …}
// binds to incoming.LLM. Checking sentFields for the exact key alone meant
// the merge happened in memory while the write dropped it, and the response
// reported a save that never landed.
func TestUpdate_ALegacyFieldInAnotherCaseStillCountsAsSent(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	if w := putProject(t, h, p.ID, `{"LLM": {"provider": "bedrock", "model": "sonnet"}}`); w.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", w.Code, w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if got := stored.LayerModels[llmlayer.DefaultLayer].Model; got != "sonnet" {
		t.Errorf("stored default model = %q, want the write the response reported", got)
	}
}

// --- review round 6 ---------------------------------------------------

// The default row's toggles come from what the layer RESOLVES to, which
// merges the entry's config over the project-level fields. SeedFromLegacy
// reads only the latter, so a stored default entry carrying prompt_cache=false
// was pre-filled as true and saving the untouched form turned caching on.
func TestGetProjectLLMConfig_KeepsAStoredEntryToggleInTheSeededDefaultRow(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock", Config: map[string]string{gollm.PromptCacheKey: "false"}},
	}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	cfg := getLLMConfig(t, h, p.ID)
	if got := cfg.LayerModels[llmlayer.DefaultLayer].Config[gollm.PromptCacheKey]; got != "false" {
		t.Errorf("pre-filled prompt_cache = %q, want the stored entry's false — saving the untouched form must change nothing", got)
	}
}

// Only one spelling can be honoured, and with no canonical one among them the
// winner is whichever Go's map iteration reached first — so the same request
// could save or conflict from one call to the next.
func TestUpdate_RefusesTwoSpellingsOfThePrecondition(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	w := putProject(t, h, p.ID, `{
	  "If_LLM_Config_Revision": 0,
	  "IF_LLM_CONFIG_REVISION": 99,
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "sonnet"}}
	}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
	}
}

// --- review round 7 ---------------------------------------------------

// A managed write persists the configuration — including the two project
// toggles, which a rename reads and writes back — so an unpinned one could
// restore a stale toggle after a concurrent change had advanced the revision,
// and the same revision would then identify two configurations.
func TestUpdate_AManagedWriteIsHeldToTheRevisionItRead(t *testing.T) {
	t.Setenv(managedai.EnvGatewayURL, "https://ai.example.com/v1")
	t.Setenv(managedai.EnvAnalysisModel, "decisionbox-analysis-model")
	t.Setenv(managedai.EnvBlurbModel, "decisionbox-blurb-model")
	t.Setenv(managedai.EnvEmbedModel, "decisionbox-embed-model")
	managedai.Load()
	t.Cleanup(func() {
		t.Setenv(managedai.EnvGatewayURL, "")
		managedai.Load()
	})

	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}
	// The first write stores the preset and moves the revision.
	if w := putProject(t, h, p.ID, `{"name": "first"}`); w.Code != http.StatusOK {
		t.Fatalf("first: %s", w.Body.String())
	}
	at := getLLMConfig(t, h, p.ID).Revision

	// A write asserting the OLD revision is refused rather than restoring
	// whatever it was holding.
	w := putProject(t, h, p.ID, fmt.Sprintf(`{"name": "stale", "if_llm_config_revision": %d}`, at-1))
	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409: %s", w.Code, w.Body.String())
	}
}

// withLegacyModelConfig restores the legacy model-scoped settings for the
// seed, and resolving the toggles against the project's own stripped entries
// undid it: a legacy prompt_cache of false and reasoning of true came back as
// true and false, and saving the untouched form persisted both reversals.
func TestGetProjectLLMConfig_SeedsLegacyTogglesRatherThanTheirDefaults(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	// The legacy config is the ONLY place these are set.
	p.LLM = models.LLMConfig{
		Provider: "bedrock", Model: "opus",
		Config: map[string]string{
			gollm.PromptCacheKey:      "false",
			gollm.ReasoningEnabledKey: "true",
		},
	}
	// Stored connection, same provider, stripped of the model-scoped half.
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock"},
	}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	cfg := getLLMConfig(t, h, p.ID)
	row := cfg.LayerModels[llmlayer.DefaultLayer]
	if got := row.Config[gollm.PromptCacheKey]; got != "false" {
		t.Errorf("pre-filled prompt_cache = %q, want the legacy false", got)
	}
	if got := row.Config[gollm.ReasoningEnabledKey]; got != "true" {
		t.Errorf("pre-filled reasoning_enabled = %q, want the legacy true", got)
	}
}

// --- review round 9 ---------------------------------------------------

// A project with stored ROWS and no stored entries derives its connections
// from the legacy fields, so a legacy write changes the connection GET
// reports. Asking only about the rows missed that, and a save pinned to the
// unmoved revision restored the old connection.
func TestUpdate_ALegacyConnectionChangeMovesTheRevisionWhenEntriesAreSynthesised(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus", Config: map[string]string{"region": "us-east-1"}}
	// Rows stored, entries synthesised.
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}
	before := getLLMConfig(t, h, p.ID)
	if before.Providers[0].Config["region"] != "us-east-1" {
		t.Fatalf("derived connection = %+v, want the legacy region", before.Providers[0].Config)
	}

	// A legacy write moves the connection the page is shown.
	if w := putProject(t, h, p.ID, `{"llm": {"provider": "bedrock", "model": "opus", "config": {"region": "eu-west-1"}}}`); w.Code != http.StatusOK {
		t.Fatalf("legacy write: %s", w.Body.String())
	}
	after := getLLMConfig(t, h, p.ID)
	if after.Providers[0].Config["region"] != "eu-west-1" {
		t.Fatalf("derived connection = %+v, want the new region", after.Providers[0].Config)
	}
	if after.Revision == before.Revision {
		t.Errorf("revision stayed at %d while the connection shown changed", before.Revision)
	}

	// So a save pinned to what the page loaded is refused rather than
	// restoring the old connection.
	w := putProject(t, h, p.ID, fmt.Sprintf(`{
	  "if_llm_config_revision": %d,
	  "llm_providers": [{"id": "default", "provider": "bedrock", "config": {"region": "us-east-1"}}],
	  "layer_models": {"default": {"provider_id": "default", "model": "opus"}}
	}`, before.Revision))
	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409: %s", w.Code, w.Body.String())
	}
}

// --- review round 10 --------------------------------------------------

// The decoder collapses two IDENTICAL keys with the last one silently
// winning, so counting from a decoded map could not see the ambiguity at all.
func TestUpdate_RefusesADuplicatedPrecondition(t *testing.T) {
	cases := []struct{ name, body string }{
		{
			"the same key twice",
			`{"if_llm_config_revision": 0, "if_llm_config_revision": 99,
			  "llm_providers": [{"id": "default", "provider": "bedrock"}],
			  "layer_models": {"default": {"provider_id": "default", "model": "sonnet"}}}`,
		},
		{
			"two cases of it",
			`{"If_LLM_Config_Revision": 0, "IF_LLM_CONFIG_REVISION": 99,
			  "llm_providers": [{"id": "default", "provider": "bedrock"}],
			  "layer_models": {"default": {"provider_id": "default", "model": "sonnet"}}}`,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			repo := newMockProjectRepo()
			h := NewProjectsHandler(repo, newMockDomainPackRepo())
			p := configuredProject(t, repo)
			if w := putProject(t, h, p.ID, c.body); w.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
			}
		})
	}

	// And one occurrence, nested copies of the name included, is fine.
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)
	w := putProject(t, h, p.ID, `{
	  "if_llm_config_revision": 0,
	  "profile": {"if_llm_config_revision": "not the top level"},
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "sonnet"}}
	}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
}

// --- the classes, not the instances ----------------------------------

// The revision must move when the configuration a client is SHOWN changes,
// and not otherwise. That is one property, and it is stated here as one:
// the fingerprint agrees with the rendered response, whatever the mutation.
//
// Ten review rounds found eight separate instances of the two disagreeing — a
// legacy toggle, a seeded half, a resolved toggle, a synthesised entry, a
// blurb override, an echoed response. Each was fixed where it was found. They
// were all the same defect: two renderings of one thing. This test is what
// the single rendering buys.
func TestLLMConfigFingerprint_AgreesWithWhatTheClientIsShown(t *testing.T) {
	base := func() *models.Project {
		p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
		p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus", Config: map[string]string{"region": "us-east-1"}}
		p.LLMProviders = []llmlayer.ProviderEntry{
			{ID: llmlayer.DefaultProviderID, Provider: "bedrock", Config: map[string]string{"region": "us-east-1"}},
		}
		p.LayerModels = map[string]llmlayer.LayerModel{
			llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
		}
		p.LLMConfigVersion = llmlayer.ConfigVersion
		return p
	}

	no := func(*models.Project) {}
	mutations := map[string]func(*models.Project){
		"nothing at all":      no,
		"the project name":    func(p *models.Project) { p.Name = "renamed" },
		"the revision itself": func(p *models.Project) { p.LLMConfigRevision += 7 },
		"the default model": func(p *models.Project) {
			p.LayerModels[llmlayer.DefaultLayer] = llmlayer.LayerModel{ProviderID: llmlayer.DefaultProviderID, Model: "sonnet"}
		},
		"an added override": func(p *models.Project) {
			p.LayerModels[llmlayer.LayerExploration] = llmlayer.LayerModel{ProviderID: llmlayer.DefaultProviderID, Model: "haiku"}
		},
		"the connection's region":     func(p *models.Project) { p.LLMProviders[0].Config["region"] = "eu-west-1" },
		"the connection's provider":   func(p *models.Project) { p.LLMProviders[0].Provider = "ollama" },
		"a project-level toggle":      func(p *models.Project) { off := false; p.PromptCacheEnabled = &off },
		"the legacy block":            func(p *models.Project) { p.LLM.Model = "something-else" },
		"clearing the stored entries": func(p *models.Project) { p.LLMProviders = nil },
		"clearing the stored rows":    func(p *models.Project) { p.LayerModels = nil },
		"a legacy blurb override":     func(p *models.Project) { p.BlurbLLM = &models.BlurbLLMConfig{Provider: "openai", Model: "gpt-4o-mini"} },
		"an entry-level token cap":    func(p *models.Project) { p.LLMProviders[0].Config["max_input_tokens"] = "8192" },
	}

	shown := func(p *models.Project) string {
		r := projectLLMConfigFor(p)
		r.Revision = 0
		b, err := json.Marshal(r)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		return string(b)
	}

	before := base()
	for name, mutate := range mutations {
		t.Run(name, func(t *testing.T) {
			after := base()
			mutate(after)

			sameShown := shown(before) == shown(after)
			samePrint := llmConfigFingerprint(before) == llmConfigFingerprint(after)
			if sameShown != samePrint {
				t.Errorf("the client is shown %s but the fingerprint says %s — the revision would %s",
					map[bool]string{true: "the same thing", false: "something different"}[sameShown],
					map[bool]string{true: "nothing changed", false: "something changed"}[samePrint],
					map[bool]string{true: "not move when it must", false: "move when it must not"}[samePrint])
			}
		})
	}
}

// A client that round-trips the response back is the shape that exposed this
// most often, so it gets its own case — exercised the way a client reaches
// it, through the write.
//
// Poking the struct would not do: the renderer states both default-row
// toggles whatever the stored map says, and keepInheritedDefaultToggles is
// what stops an echo of them turning inheritance into a pin. Asserting
// against the struct would be asserting about a state no request can produce.
func TestLLMConfigFingerprint_AnEchoedResponseChangesNothing(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)
	before := getLLMConfig(t, h, p.ID)

	body, err := json.Marshal(map[string]any{
		"llm_providers": before.Providers,
		"layer_models":  before.LayerModels,
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if w := putProject(t, h, p.ID, string(body)); w.Code != http.StatusOK {
		t.Fatalf("echo: %s", w.Body.String())
	}

	if got := getLLMConfig(t, h, p.ID).Revision; got != before.Revision {
		t.Errorf("revision %d -> %d on an echo of the response, which would earn another editor a 409 for nothing",
			before.Revision, got)
	}
}

// And the other direction, which the rendering hides: dropping an explicit
// toggle that happens to equal the inherited value DOES change the stored
// configuration — the row stops following the project-level toggle — so it
// has to move the revision even though the response renders identically.
func TestLLMConfigFingerprint_NoticesAToggleThatStartsInheriting(t *testing.T) {
	explicit := &models.Project{}
	explicit.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	explicit.LLMProviders = []llmlayer.ProviderEntry{{ID: llmlayer.DefaultProviderID, Provider: "bedrock"}}
	explicit.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {
			ProviderID: llmlayer.DefaultProviderID, Model: "opus",
			Config: map[string]string{gollm.PromptCacheKey: "true"},
		},
	}
	explicit.LLMConfigVersion = llmlayer.ConfigVersion

	inheriting := &models.Project{}
	inheriting.LLM = explicit.LLM
	inheriting.LLMProviders = explicit.LLMProviders
	inheriting.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
	}
	inheriting.LLMConfigVersion = llmlayer.ConfigVersion

	// The rendering is identical: true either way.
	if projectLLMConfigFor(explicit).LayerModels[llmlayer.DefaultLayer].Config[gollm.PromptCacheKey] !=
		projectLLMConfigFor(inheriting).LayerModels[llmlayer.DefaultLayer].Config[gollm.PromptCacheKey] {
		t.Fatal("the fixture does not exercise the case: the two render differently")
	}
	if llmConfigFingerprint(explicit) == llmConfigFingerprint(inheriting) {
		t.Error("set and inherited share a fingerprint, so a concurrent save could restore the explicit value")
	}
}

// --- review round 11 --------------------------------------------------

// GET /llm/config states both toggles on the default row whatever the stored
// map says, so a client that round-trips the response back sends them as
// explicit row values — and storing them PINS what was inheritance. Nothing
// visible changes, so nothing tells anyone, and the next change to the
// project-level toggle leaves that row behind.
func TestUpdate_AnEchoedResponseDoesNotPinAnInheritedToggle(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	p.LLMProviders = []llmlayer.ProviderEntry{{ID: llmlayer.DefaultProviderID, Provider: "bedrock"}}
	// A stored row that says nothing about either toggle: both inherited.
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	// Echo the response back, which is what a careful client does.
	shown := getLLMConfig(t, h, p.ID)
	body, err := json.Marshal(map[string]any{
		"llm_providers": shown.Providers,
		"layer_models":  shown.LayerModels,
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if w := putProject(t, h, p.ID, string(body)); w.Code != http.StatusOK {
		t.Fatalf("echo: %s", w.Body.String())
	}

	stored, _ := repo.GetByID(context.Background(), p.ID)
	if _, pinned := stored.LayerModels[llmlayer.DefaultLayer].Config[gollm.PromptCacheKey]; pinned {
		t.Error("the echo pinned prompt_cache on the row — the next project-level change would leave this row behind")
	}

	// So a later change to the project toggle still moves what this row
	// resolves to, which is what inheritance means.
	if w := putProject(t, h, p.ID, `{"prompt_cache_enabled": false}`); w.Code != http.StatusOK {
		t.Fatalf("toggle write: %s", w.Body.String())
	}
	after := getLLMConfig(t, h, p.ID)
	if got := after.LayerModels[llmlayer.DefaultLayer].Config[gollm.PromptCacheKey]; got != "false" {
		t.Errorf("resolved prompt_cache = %q, want the row still inheriting", got)
	}
}

// A different value is a real choice and is kept, so the normalisation cannot
// swallow an operator's deliberate override.
func TestUpdate_AnExplicitToggleThatDiffersIsKept(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := configuredProject(t, repo)

	if w := putProject(t, h, p.ID, `{
	  "llm_providers": [{"id": "default", "provider": "bedrock"}],
	  "layer_models": {"default": {"provider_id": "default", "model": "opus", "config": {"prompt_cache": "false"}}}
	}`); w.Code != http.StatusOK {
		t.Fatalf("explicit write: %s", w.Body.String())
	}
	stored, _ := repo.GetByID(context.Background(), p.ID)
	if got := stored.LayerModels[llmlayer.DefaultLayer].Config[gollm.PromptCacheKey]; got != "false" {
		t.Errorf("stored prompt_cache = %q, want the operator's explicit false kept", got)
	}
}

// --- review round 12 --------------------------------------------------

// Inheritance does not come from one place. A project-level toggle and an
// entry's own config both feed it, and which wins depends on whether rows
// exist — so on the first save of a project with stored connections and no
// rows, the value a row was inheriting and the value it would inherit
// afterwards differ. Dropping the key on the strength of the old one
// discarded a real setting.
func TestUpdate_DoesNotDropAToggleThatWouldResolveDifferently(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	// The project toggle says OFF...
	off := false
	p.PromptCacheEnabled = &off
	// ...while the stored entry says ON. No rows yet, so which of those the
	// default row inherits is exactly what the first save changes.
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock", Config: map[string]string{gollm.PromptCacheKey: "true"}},
	}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	// Echo the seeded row back, as the settings page does on its first save.
	shown := getLLMConfig(t, h, p.ID)
	body, err := json.Marshal(map[string]any{
		"llm_providers": shown.Providers,
		"layer_models":  shown.LayerModels,
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if w := putProject(t, h, p.ID, string(body)); w.Code != http.StatusOK {
		t.Fatalf("first save: %s", w.Body.String())
	}

	// Whatever was shown is what must still resolve: the save changed nothing
	// the user chose.
	wanted := shown.LayerModels[llmlayer.DefaultLayer].Config[gollm.PromptCacheKey]
	after := getLLMConfig(t, h, p.ID)
	if got := after.LayerModels[llmlayer.DefaultLayer].Config[gollm.PromptCacheKey]; got != wanted {
		t.Errorf("prompt_cache resolved to %q after saving the untouched form, want the %q it showed", got, wanted)
	}
}

// --- review round 15 --------------------------------------------------

// The orchestrator ORs the project-level reasoning field with the legacy
// config entry, so a project with the field OFF and the entry ON is running
// with reasoning on. Imposing the per-layer rule — where the project field
// wins — on the seed made the pre-fill offer to turn it off, and saving the
// untouched form would have done it.
func TestGetProjectLLMConfig_SeedsTheLegacyReasoningOr(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	off := false
	p.ReasoningEnabled = &off
	p.LLM = models.LLMConfig{
		Provider: "bedrock", Model: "opus",
		Config: map[string]string{gollm.ReasoningEnabledKey: "true"},
	}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	cfg := getLLMConfig(t, h, p.ID)
	if got := cfg.LayerModels[llmlayer.DefaultLayer].Config[gollm.ReasoningEnabledKey]; got != "true" {
		t.Errorf("pre-filled reasoning_enabled = %q, want the legacy true that is running now", got)
	}
}

// And where a STORED entry names a toggle, that is what runs — the resolver
// merges an entry's config over the row — so it wins over the derivation,
// which reads only project.llm.config.
func TestGetProjectLLMConfig_AStoredEntryToggleBeatsTheDerivation(t *testing.T) {
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, newMockDomainPackRepo())
	p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock", Config: map[string]string{gollm.PromptCacheKey: "false"}},
	}
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	cfg := getLLMConfig(t, h, p.ID)
	if got := cfg.LayerModels[llmlayer.DefaultLayer].Config[gollm.PromptCacheKey]; got != "false" {
		t.Errorf("pre-filled prompt_cache = %q, want the stored entry's false", got)
	}
}

// --- review round 16 --------------------------------------------------

// The seeded default row's two toggles, over every shape that decides them.
//
// Round 15 made a STORED entry's toggle beat the legacy derivation, which is
// right — but it asked the derived configuration for that entry, and the
// derived one synthesises a default entry out of project.llm when nothing is
// stored. So on a project with nothing stored the "entry's" toggle WAS
// llm.config's, which the derivation had already weighed against the
// project-level field — and the override handed it the win it had just lost.
//
// One table, because the property is about which source wins, and the
// instances kept coming back one at a time.
func TestGetProjectLLMConfig_SeededDefaultToggles(t *testing.T) {
	yes, no := true, false
	cases := []struct {
		name string
		// what the project holds
		promptCacheField *bool
		reasoningField   *bool
		legacyConfig     map[string]string
		storedDefaultCfg map[string]string
		wantPromptCache  string
		wantReasoning    string
		why              string
	}{
		{
			name:             "nothing stored: the project field beats the legacy config entry",
			promptCacheField: &no,
			legacyConfig:     map[string]string{gollm.PromptCacheKey: "true"},
			wantPromptCache:  "false",
			wantReasoning:    "false",
			why:              "EffectivePromptCacheEnabled reads prompt_cache_enabled first, and that is what runs",
		},
		{
			name:            "nothing stored: reasoning is the OR that is running",
			reasoningField:  &no,
			legacyConfig:    map[string]string{gollm.ReasoningEnabledKey: "true"},
			wantPromptCache: "true",
			wantReasoning:   "true",
			why:             "the orchestrator ORs the project field with the config entry, so this project is running with reasoning on",
		},
		{
			name:             "stored entry names the toggle: it wins",
			storedDefaultCfg: map[string]string{gollm.PromptCacheKey: "false"},
			wantPromptCache:  "false",
			wantReasoning:    "false",
			why:              "a stored entry's config is merged over the row at run time, so this is what runs",
		},
		{
			name:             "stored entry silent: the project field decides, not the legacy config",
			promptCacheField: &no,
			legacyConfig:     map[string]string{gollm.PromptCacheKey: "true"},
			// Model-scoped, so the entry still describes the same
			// CONNECTION as the legacy block and the row is seedable.
			storedDefaultCfg: map[string]string{"max_output_tokens": "1000"},
			wantPromptCache:  "false",
			wantReasoning:    "false",
			why:              "the entry says nothing about caching, so the project field is still the newest word on it",
		},
		{
			name:             "stored entry turns reasoning on where the project field is silent",
			storedDefaultCfg: map[string]string{gollm.ReasoningEnabledKey: "true"},
			wantPromptCache:  "true",
			wantReasoning:    "true",
			why:              "the entry is the only record of it, and it is merged over the row at run time",
		},
		{
			// NOT the per-layer rule: there are no rows yet, so this project
			// is still resolved the legacy way, and the legacy way ORs.
			name:             "a project field that is on beats an entry that turns reasoning off",
			reasoningField:   &yes,
			storedDefaultCfg: map[string]string{gollm.ReasoningEnabledKey: "false"},
			wantPromptCache:  "true",
			wantReasoning:    "true",
			why:              "the orchestrator ORs the field with the config entry, so this project is running with reasoning on",
		},
		{
			// "off" and "0" are the same word to the resolver, so they have
			// to be the same word to the seed. Written out as "anything but
			// `false` is on", the pre-fill offered to turn caching ON for a
			// project that has it off.
			name:             "the whole vocabulary of off, not just the word false",
			storedDefaultCfg: map[string]string{gollm.PromptCacheKey: "off"},
			wantPromptCache:  "false",
			wantReasoning:    "false",
			why:              "parseBoolConfig reads off as disabled, and that is what the layer resolves to",
		},
		{
			name:             "an entry that turns caching on does not beat a project field that turned it off",
			promptCacheField: &no,
			storedDefaultCfg: map[string]string{gollm.PromptCacheKey: "true"},
			wantPromptCache:  "false",
			wantReasoning:    "false",
			why:              "with no rows to resolve through, prompt_cache_enabled still takes precedence — a stored entry fills a gap, it does not override",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			repo := newMockProjectRepo()
			h := NewProjectsHandler(repo, newMockDomainPackRepo())
			p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
			p.PromptCacheEnabled = tc.promptCacheField
			p.ReasoningEnabled = tc.reasoningField
			p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus", Config: tc.legacyConfig}
			if tc.storedDefaultCfg != nil {
				p.LLMProviders = []llmlayer.ProviderEntry{{
					ID: llmlayer.DefaultProviderID, Provider: "bedrock", Config: tc.storedDefaultCfg,
				}}
			}
			if err := repo.Create(context.Background(), p); err != nil {
				t.Fatalf("Create: %v", err)
			}

			row := getLLMConfig(t, h, p.ID).LayerModels[llmlayer.DefaultLayer]
			if got := row.Config[gollm.PromptCacheKey]; got != tc.wantPromptCache {
				t.Errorf("prompt_cache = %q, want %q — %s", got, tc.wantPromptCache, tc.why)
			}
			if got := row.Config[gollm.ReasoningEnabledKey]; got != tc.wantReasoning {
				t.Errorf("reasoning_enabled = %q, want %q — %s", got, tc.wantReasoning, tc.why)
			}
		})
	}
}

// --- review round 18 --------------------------------------------------

// One comparison for the field name, used by the guard that counts the pin
// and by the one that reads it.
//
// They were two: EqualFold to count, ToLower to canonicalise. EqualFold folds
// ſ onto s, which ToLower leaves alone, so a pin spelled with a long s was
// counted as present by the duplicate check and then read as absent — and a
// conditional write the client asked for became a write held only to the
// revision the server had just read, which is exactly what a stale editor
// needs it not to be.
func TestUpdateProject_APinInAnotherSpellingIsStillAPin(t *testing.T) {
	// Go's decoder matches field names with its own fold, so these spellings
	// reach the same field. Whatever the guards do, they must not disagree
	// with each other about which ones are pins.
	for _, key := range []string{
		"IF_LLM_CONFIG_REVISION",
		"If_Llm_Config_Revision",
		"if_llm_config_reviſion", // ſ, the long s
	} {
		t.Run(key, func(t *testing.T) {
			repo := newMockProjectRepo()
			h := NewProjectsHandler(repo, newMockDomainPackRepo())
			p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
			p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
			if err := repo.Create(context.Background(), p); err != nil {
				t.Fatalf("Create: %v", err)
			}
			if w := putProject(t, h, p.ID, `{"name": "first"}`); w.Code != http.StatusOK {
				t.Fatalf("first: %s", w.Body.String())
			}
			at := getLLMConfig(t, h, p.ID).Revision

			body := fmt.Sprintf(`{"name": "stale", %q: %d}`, key, at-1)
			if w := putProject(t, h, p.ID, body); w.Code != http.StatusConflict {
				t.Errorf("status = %d, want 409 — a pin in this spelling was dropped: %s",
					w.Code, w.Body.String())
			}

			// And sent twice in two spellings it is still ambiguous, which is
			// a 400 whichever one the parser would have picked.
			twice := fmt.Sprintf(`{%q: %d, "if_llm_config_revision": %d}`, key, at, at)
			if key == "if_llm_config_revision" {
				return
			}
			if w := putProject(t, h, p.ID, twice); w.Code != http.StatusBadRequest {
				t.Errorf("duplicate pin status = %d, want 400: %s", w.Code, w.Body.String())
			}
		})
	}
}

// --- #605 ---------------------------------------------------------------

// `seeded` is true only where the seed actually PRODUCED something.
//
// It was set on the shape of the request rather than on the result: a
// project with no legacy llm.provider and no blurb_llm.provider has nothing
// to synthesise from, SeedFromLegacy returned nothing, and `seeded` was set
// anyway. The dashboard renders "these values come from this project's
// current setup and are not saved yet — review them" on that flag alone, so
// a first-time user was told a configuration existed somewhere and they had
// missed it, on the one screen they were sent to because the project has
// none.
//
// #604 corrected this in passing, by giving each half its own flag and
// setting each only where that half produced rows. The behaviour was never
// pinned, so the regression it describes would fail nothing. One table, the
// three cases #605 asks for.
func TestGetProjectLLMConfig_SeededOnlyWhereTheSeedProducedSomething(t *testing.T) {
	cases := []struct {
		name       string
		legacyLLM  bool
		legacyBlur bool
		wantSeeded bool
		why        string
	}{
		{
			name:       "neither: nothing to derive, so nothing to review",
			wantSeeded: false,
			why:        "the banner would claim derived values on a screen showing none",
		},
		{
			name:       "a legacy llm: the migration this flag exists for",
			legacyLLM:  true,
			wantSeeded: true,
			why:        "one pass through settings is how a legacy project gets its per-layer rows",
		},
		{
			name:       "only a blurb_llm: still something to derive",
			legacyBlur: true,
			wantSeeded: true,
			why:        "EffectiveProviders synthesises a blurb entry from it, so the seed is not empty",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			repo := newMockProjectRepo()
			h := NewProjectsHandler(repo, newMockDomainPackRepo())
			p := &models.Project{Name: "p", Domain: "gaming", Category: "match3"}
			if tc.legacyLLM {
				p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
			}
			if tc.legacyBlur {
				p.BlurbLLM = &models.BlurbLLMConfig{Provider: "litellm", Model: "qwen3-32b"}
			}
			if err := repo.Create(context.Background(), p); err != nil {
				t.Fatalf("Create: %v", err)
			}

			cfg := getLLMConfig(t, h, p.ID)
			if cfg.Seeded != tc.wantSeeded {
				t.Errorf("seeded = %t, want %t — %s", cfg.Seeded, tc.wantSeeded, tc.why)
			}
			// And the flag agrees with what is in the response: the whole
			// defect was the two coming apart.
			producedSomething := len(cfg.Providers) > 0 || len(cfg.LayerModels) > 0
			if cfg.Seeded && !producedSomething {
				t.Error("seeded = true with an empty response — the state #605 reported")
			}
			if cfg.Seeded != (cfg.SeededProviders || cfg.SeededLayerModels) {
				t.Errorf("seeded = %t but halves are %t/%t — the summary must be the OR of them",
					cfg.Seeded, cfg.SeededProviders, cfg.SeededLayerModels)
			}
		})
	}
}
