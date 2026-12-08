// Package azurefoundry provides an llm.Provider for Azure AI Foundry
// (Microsoft Foundry). Supports Claude via the Anthropic Messages API
// and OpenAI-family models via the OpenAI Chat Completions API, both
// served from a single Azure resource endpoint.
//
// Dispatch is catalog-driven: each model in the registered ProviderMeta
// catalog declares its wire. Customer-renamed deployments (Foundry
// allows per-tenant aliases) fall through to the FamilyInferrer's
// prefix table; truly custom names need wire_override.
//
// Configuration:
//
//	endpoint=https://my-resource.services.ai.azure.com
//	api_key=your-azure-api-key
//	model=claude-sonnet-4-6  (or gpt-5, gpt-4o, etc.)
//	wire_override=anthropic|openai-compat  (optional)
//
// Endpoint routing:
//
//	WireAnthropic    → POST {endpoint}/anthropic/v1/messages
//	WireOpenAICompat → POST {endpoint}/openai/v1/chat/completions
//
// References:
//
//	https://platform.claude.com/docs/en/build-with-claude/claude-in-microsoft-foundry
//	https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/endpoints
package azurefoundry

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// providerName is the registry key.
const providerName = "azure-foundry"

// azureFoundryDefaultTimeout is the historical default HTTP timeout
// for Azure Foundry calls. Operators raise it via the
// LLM_TIMEOUT env var or per-project timeout_seconds when
// long-form generations run past 5 minutes.
const azureFoundryDefaultTimeout = 300 * time.Second

func init() {
	gollm.RegisterWithMeta(providerName, factory, gollm.ProviderMeta{
		Name:        "Azure AI Foundry",
		Description: "Microsoft Azure-managed AI platform — Claude & OpenAI models with API key auth",
		ConfigFields: append(append(append([]gollm.ConfigField{
			{Key: "endpoint", Label: "Endpoint URL", Required: true, Type: "string", Placeholder: "https://my-resource.services.ai.azure.com"},
			{
				Key:         "model",
				Label:       "Model",
				Required:    true,
				Type:        "string",
				FreeText:    true,
				Default:     "claude-sonnet-4-6",
				Placeholder: "claude-sonnet-4-6 or gpt-4o",
				Description: "Pick a catalogued model or type any Azure deployment name.",
			},
			{
				Key:   "wire_override",
				Label: "Wire override",
				Type:  "string",
				Description: "Leave on auto unless your deployment is not yet in the catalog. " +
					"Azure Foundry supports Anthropic (Claude) and OpenAI Chat Completions.",
				Options: []gollm.ConfigOption{
					{Value: "", Label: "Auto — use model catalog"},
					{Value: string(gollm.WireAnthropic), Label: "Anthropic Messages (Claude)"},
					{Value: string(gollm.WireOpenAICompat), Label: "OpenAI Chat Completions"},
				},
			},
		}, gollm.ContextWindowConfigFields()...), gollm.TLSConfigFields()...), gollm.PromptCacheConfigFields()...),
		AuthMethods: []gollm.AuthMethod{
			{
				ID: "api_key", Name: "API Key",
				Description: "Azure AI Foundry API key.",
				Fields: []gollm.ConfigField{
					{Key: "credentials_json", Label: "API Key", Required: true, Type: "credential", Placeholder: "your-azure-api-key"},
				},
			},
		},
		Models: buildAzureFoundryCatalog(),
		// Unknown deployments default to 64K output (#338); catalogued
		// models resolve to their exact caps first.
		DefaultMaxOutputTokens: 64000,
		FamilyInferrer:         inferAzureWire,
		ImageInput:             azureImageInput,
	})
}

// azureImageInput is the ProviderMeta.ImageInput hook. Images travel on a
// tool result, and the Foundry Claude path rejects tool results (no tool
// use there yet), so only the OpenAI-compatible wire can carry them — and
// only to a model whose catalog row says it takes them. The wire is
// resolved the way dispatch does, honouring the project's wire_override.
func azureImageInput(model string, cfg gollm.ProviderConfig) bool {
	meta, ok := gollm.GetProviderMeta(providerName)
	if !ok {
		return false
	}
	wire, err := meta.ResolveWire(model, gollm.ParseWire(cfg["wire_override"]))
	return err == nil && wire == gollm.WireOpenAICompat && meta.ImageInputFor(model)
}

func factory(cfg gollm.ProviderConfig) (gollm.Provider, error) {
	endpoint := cfg["endpoint"]
	if endpoint == "" {
		return nil, fmt.Errorf("azure-foundry: endpoint is required")
	}
	endpoint = strings.TrimRight(endpoint, "/")

	apiKey := cfg["credentials_json"]
	if apiKey == "" {
		return nil, fmt.Errorf("azure-foundry: API key is required")
	}

	// model is optional at construction time: the dashboard's
	// "Load models" flow constructs the provider without a model
	// picked so it can call ListModels(). Chat() / Validate()
	// check for an empty model at call time and return a clear
	// "constructed without a model (list-only)" error then.
	// Matches the Ollama provider's list-only-construction pattern.
	model := cfg["model"]

	wireOverride := gollm.WireUnknown
	if raw := cfg["wire_override"]; raw != "" {
		parsed := gollm.ParseWire(raw)
		// Azure Foundry dispatches on Anthropic and OpenAICompat
		// only — reject other wires at factory time.
		if parsed != gollm.WireAnthropic && parsed != gollm.WireOpenAICompat {
			return nil, fmt.Errorf(
				"azure-foundry: invalid wire_override %q; use one of: %s, %s",
				raw, gollm.WireAnthropic, gollm.WireOpenAICompat,
			)
		}
		wireOverride = parsed
	}

	timeout := gollm.ResolveHTTPTimeout(cfg, azureFoundryDefaultTimeout)
	httpClient, err := gollm.HTTPClientFor(cfg, timeout)
	if err != nil {
		return nil, fmt.Errorf("azure-foundry: %w", err)
	}

	return &AzureFoundryProvider{
		endpoint:     endpoint,
		apiKey:       apiKey,
		model:        model,
		wireOverride: wireOverride,
		httpClient:   httpClient,
		promptCache:  gollm.PromptCacheEnabled(cfg),
	}, nil
}

// AzureFoundryProvider implements llm.Provider for Azure AI Foundry.
type AzureFoundryProvider struct {
	endpoint     string
	apiKey       string
	model        string
	wireOverride gollm.Wire
	httpClient   *http.Client
	// promptCache places prompt-cache breakpoints on Claude requests
	// (project config prompt_cache, on unless "false").
	promptCache bool
}

// Validate exercises the same dispatch path as a real Chat call with
// max_tokens=1 so credentials and model availability are both checked.
func (p *AzureFoundryProvider) Validate(ctx context.Context) error {
	if p.model == "" {
		return fmt.Errorf("azure-foundry: provider was constructed without a model (list-only); call NewProvider again with cfg[\"model\"] set before validating")
	}
	_, err := p.Chat(ctx, gollm.ChatRequest{
		Model:     p.model,
		Messages:  []gollm.Message{{Role: "user", Content: "hi"}},
		MaxTokens: 1,
	})
	if err != nil {
		return fmt.Errorf("azure-foundry: validation failed: %w", err)
	}
	return nil
}

// Chat sends a conversation to Azure AI Foundry, dispatching per the
// wire resolved from the catalog (or the configured wire_override).
func (p *AzureFoundryProvider) Chat(ctx context.Context, req gollm.ChatRequest) (*gollm.ChatResponse, error) {
	if req.Model == "" {
		req.Model = p.model
	}
	if req.Model == "" {
		// List-only construction reached Chat; surface a clear error
		// rather than letting the dispatcher fail on an unresolvable
		// wire later in the stack.
		return nil, fmt.Errorf("azure-foundry: chat requires a model — neither ChatRequest.Model nor provider model is set (list-only construction)")
	}
	return p.dispatch(ctx, req)
}
