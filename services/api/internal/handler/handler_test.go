package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/api/internal/runner"

	_ "github.com/decisionbox-io/decisionbox/providers/embedding/ollama"
	_ "github.com/decisionbox-io/decisionbox/providers/embedding/openai"
	_ "github.com/decisionbox-io/decisionbox/providers/llm/bedrock"
	_ "github.com/decisionbox-io/decisionbox/providers/llm/claude"
	_ "github.com/decisionbox-io/decisionbox/providers/llm/ollama"
	_ "github.com/decisionbox-io/decisionbox/providers/llm/openai"
	_ "github.com/decisionbox-io/decisionbox/providers/llm/vertex-ai"
	_ "github.com/decisionbox-io/decisionbox/providers/warehouse/bigquery"
)

func TestHealthCheck(t *testing.T) {
	req := httptest.NewRequest("GET", "/api/v1/health", nil)
	w := httptest.NewRecorder()

	HealthCheck(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	data := resp.Data.(map[string]interface{})
	if data["status"] != "ok" {
		t.Errorf("status = %v", data["status"])
	}
}

func TestWriteJSON(t *testing.T) {
	w := httptest.NewRecorder()
	writeJSON(w, http.StatusOK, map[string]string{"key": "value"})

	if w.Header().Get("Content-Type") != "application/json" {
		t.Error("missing Content-Type header")
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	if resp.Error != "" {
		t.Errorf("unexpected error: %s", resp.Error)
	}
}

func TestWriteError(t *testing.T) {
	w := httptest.NewRecorder()
	writeError(w, http.StatusBadRequest, "something broke")

	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	if resp.Error != "something broke" {
		t.Errorf("error = %q", resp.Error)
	}
}

func TestDecodeJSON(t *testing.T) {
	body := strings.NewReader(`{"name": "test"}`)
	req := httptest.NewRequest("POST", "/", body)

	var data struct {
		Name string `json:"name"`
	}
	if err := decodeJSON(req, &data); err != nil {
		t.Fatalf("decode error: %v", err)
	}
	if data.Name != "test" {
		t.Errorf("name = %q", data.Name)
	}
}

func TestDecodeJSON_Invalid(t *testing.T) {
	body := strings.NewReader(`{invalid}`)
	req := httptest.NewRequest("POST", "/", body)

	var data struct{}
	if err := decodeJSON(req, &data); err == nil {
		t.Error("should error on invalid JSON")
	}
}

// Validator tests live in services/api/models/domainpack_validator_test.go
// alongside the function under test.

// --- Provider Endpoints ---

func TestProvidersHandler_ListLLM(t *testing.T) {
	h := NewProvidersHandler()
	req := httptest.NewRequest("GET", "/api/v1/providers/llm", nil)
	w := httptest.NewRecorder()

	h.ListLLMProviders(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("status = %d", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	providers := resp.Data.([]interface{})
	if len(providers) < 3 {
		t.Errorf("LLM providers = %d, want >= 3", len(providers))
	}

	for _, p := range providers {
		pm := p.(map[string]interface{})
		if pm["id"] == nil || pm["id"] == "" {
			t.Error("provider should have id")
		}
		if pm["name"] == nil || pm["name"] == "" {
			t.Errorf("provider %v should have name", pm["id"])
		}
	}
}

func TestProvidersHandler_ListWarehouse(t *testing.T) {
	h := NewProvidersHandler()
	req := httptest.NewRequest("GET", "/api/v1/providers/warehouse", nil)
	w := httptest.NewRecorder()

	h.ListWarehouseProviders(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("status = %d", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	providers := resp.Data.([]interface{})
	if len(providers) < 1 {
		t.Errorf("warehouse providers = %d, want >= 1", len(providers))
	}

	for _, p := range providers {
		pm := p.(map[string]interface{})
		if pm["id"] == "bigquery" {
			fields := pm["config_fields"].([]interface{})
			if len(fields) < 2 {
				t.Errorf("bigquery should have >= 2 config fields")
			}
		}
	}
}

func TestProvidersHandler_ListEmbedding(t *testing.T) {
	h := NewProvidersHandler()
	req := httptest.NewRequest("GET", "/api/v1/providers/embedding", nil)
	w := httptest.NewRecorder()

	h.ListEmbeddingProviders(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("status = %d", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	providers := resp.Data.([]interface{})
	if len(providers) < 2 {
		t.Errorf("embedding providers = %d, want >= 2 (openai, ollama)", len(providers))
	}

	for _, p := range providers {
		pm := p.(map[string]interface{})
		if pm["id"] == "openai" {
			models := pm["models"].([]interface{})
			if len(models) < 2 {
				t.Errorf("openai should have >= 2 models")
			}
		}
	}
}

func TestProvidersHandler_LLMProviderHasConfigFields(t *testing.T) {
	h := NewProvidersHandler()
	req := httptest.NewRequest("GET", "/api/v1/providers/llm", nil)
	w := httptest.NewRecorder()

	h.ListLLMProviders(w, req)

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	providers := resp.Data.([]interface{})

	for _, p := range providers {
		pm := p.(map[string]interface{})
		if pm["id"] == "claude" {
			fields := pm["config_fields"].([]interface{})
			keys := make(map[string]bool)
			for _, f := range fields {
				fm := f.(map[string]interface{})
				keys[fm["key"].(string)] = true
			}
			if !keys["model"] {
				t.Error("claude should have model config field")
			}
			// api_key field moved to AuthMethods after the credential
			// abstraction landed; verify it surfaces there now.
			auths, _ := pm["auth_methods"].([]interface{})
			if len(auths) != 1 {
				t.Errorf("claude should have exactly one auth method, got %d", len(auths))
				continue
			}
			am := auths[0].(map[string]interface{})
			if am["id"] != "api_key" {
				t.Errorf("claude auth method id = %v, want api_key", am["id"])
			}
		}
	}
}

// --- Process Tracker ---

func TestDiscoveriesHandler_HasRunner(t *testing.T) {
	r := runner.NewSubprocessRunner()
	h := &DiscoveriesHandler{agentRunner: r}
	if h.agentRunner == nil {
		t.Error("handler should have agent runner")
	}
}

func TestLLMProviders_HavePricing(t *testing.T) {
	// Every shipped LLM provider except Ollama (local runtime, free)
	// must carry pricing on at least one catalog entry. PricingFor on
	// any catalog ID returns ok=true with a non-zero value.
	for _, meta := range gollm.RegisteredProvidersMeta() {
		if meta.ID == "ollama" {
			continue
		}
		// Test fixtures register providers prefixed "test-" to
		// exercise handler-level paths (trim, typed errors). They
		// are not shipped models — skip the pricing assertion for
		// them rather than papering over with fake numbers.
		if strings.HasPrefix(meta.ID, "test-") {
			continue
		}
		hasPricing := false
		for _, e := range meta.Models {
			if e.Pricing.InputPerMillion > 0 || e.Pricing.OutputPerMillion > 0 {
				hasPricing = true
				break
			}
		}
		if !hasPricing {
			t.Errorf("LLM provider %q has no Pricing on any catalog entry", meta.ID)
		}
	}
}

func TestWarehouseProviders_HavePricing(t *testing.T) {
	for _, meta := range gowarehouse.RegisteredProvidersMeta() {
		if meta.DefaultPricing == nil {
			t.Errorf("warehouse provider %q has no DefaultPricing", meta.ID)
		}
	}
}

func TestLLMProvider_ClaudePricing(t *testing.T) {
	meta, ok := gollm.GetProviderMeta("claude")
	if !ok {
		t.Fatal("claude provider not registered")
	}
	for _, model := range []string{"claude-sonnet-4-6", "claude-opus-4-7"} {
		p, ok := meta.PricingFor(model)
		if !ok {
			t.Errorf("%s: pricing missing", model)
			continue
		}
		if p.InputPerMillion <= 0 || p.OutputPerMillion <= 0 {
			t.Errorf("%s pricing invalid: %+v", model, p)
		}
	}
}

// --- Handler constructors ---

func TestNewProjectsHandler(t *testing.T) {
	h := NewProjectsHandler(nil, nil)
	if h == nil {
		t.Fatal("NewProjectsHandler returned nil")
	}
}

func TestNewPricingHandler(t *testing.T) {
	h := NewPricingHandler(nil)
	if h == nil {
		t.Fatal("NewPricingHandler returned nil")
	}
}

func TestNewFeedbackHandler(t *testing.T) {
	h := NewFeedbackHandler(nil, nil, nil)
	if h == nil {
		t.Fatal("NewFeedbackHandler returned nil")
	}
}

func TestNewDomainsHandler(t *testing.T) {
	h := NewDomainsHandler(nil)
	if h == nil {
		t.Fatal("NewDomainsHandler returned nil")
	}
}

func TestNewDomainPacksHandler(t *testing.T) {
	h := NewDomainPacksHandler(nil)
	if h == nil {
		t.Fatal("NewDomainPacksHandler returned nil")
	}
}

func TestNewProvidersHandler(t *testing.T) {
	h := NewProvidersHandler()
	if h == nil {
		t.Fatal("NewProvidersHandler returned nil")
	}
}

func TestNewSecretsHandler(t *testing.T) {
	h := NewSecretsHandler(nil, nil)
	if h == nil {
		t.Fatal("NewSecretsHandler returned nil")
	}
}

func TestNewTestConnectionHandler(t *testing.T) {
	h := NewTestConnectionHandler(nil, nil)
	if h == nil {
		t.Fatal("NewTestConnectionHandler returned nil")
	}
}

func TestHealthCheck_ResponseFormat(t *testing.T) {
	req := httptest.NewRequest("GET", "/api/v1/health", nil)
	w := httptest.NewRecorder()

	HealthCheck(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", w.Code)
	}
	if w.Header().Get("Content-Type") != "application/json" {
		t.Errorf("Content-Type = %q", w.Header().Get("Content-Type"))
	}
}
