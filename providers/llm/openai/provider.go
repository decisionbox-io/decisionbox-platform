// Package openai provides an llm.Provider backed by the OpenAI API.
// Uses net/http directly (no SDK dependency) for minimal footprint.
//
// Register via init():
//
//	import _ "github.com/decisionbox-io/decisionbox/providers/llm/openai"
//
// Configuration:
//
//	LLM_PROVIDER=openai
//	LLM_API_KEY=sk-...
//	LLM_MODEL=gpt-4o
package openai

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	"github.com/decisionbox-io/decisionbox/libs/go-common/llm/openaicompat"
)

const defaultBaseURL = "https://api.openai.com/v1"

// openaiDefaultTimeout is the historical default HTTP timeout for the
// OpenAI chat-completions call. Operators raise it via the
// LLM_TIMEOUT env var or per-project timeout_seconds when
// long-form generations run past 5 minutes.
const openaiDefaultTimeout = 5 * time.Minute

func init() {
	gollm.RegisterWithMeta("openai", func(cfg gollm.ProviderConfig) (gollm.Provider, error) {
		apiKey := cfg["credentials_json"]
		if apiKey == "" {
			return nil, fmt.Errorf("openai: API key is required")
		}

		model := cfg["model"]
		if model == "" {
			model = "gpt-4o"
		}

		baseURL := cfg["base_url"]
		if baseURL == "" {
			baseURL = defaultBaseURL
		}

		timeout := gollm.ResolveHTTPTimeout(cfg, openaiDefaultTimeout)
		client, err := gollm.HTTPClientFor(cfg, timeout)
		if err != nil {
			return nil, fmt.Errorf("openai: %w", err)
		}
		return NewOpenAIProviderWithClient(apiKey, model, baseURL, client), nil
	}, gollm.ProviderMeta{
		Name:        "OpenAI",
		Description: "OpenAI API - GPT-4o, GPT-4o-mini, and compatible APIs",
		ConfigFields: append(append(append([]gollm.ConfigField{
			{
				Key:         "model",
				Label:       "Model",
				Required:    true,
				Type:        "string",
				FreeText:    true,
				Default:     "gpt-4o",
				Description: "Pick a catalogued model or type any OpenAI model ID.",
			},
			{Key: "base_url", Label: "Base URL", Type: "string", Default: "https://api.openai.com/v1", Description: "For OpenAI-compatible APIs"},
		}, gollm.ContextWindowConfigFields()...), gollm.TLSConfigFields()...), gollm.ImageInputConfigFields()...),
		AuthMethods: []gollm.AuthMethod{
			{
				ID: "api_key", Name: "API Key",
				Description: "OpenAI API key (or compatible API key for self-hosted gateways).",
				Fields: []gollm.ConfigField{
					{Key: "credentials_json", Label: "API Key", Required: true, Type: "credential", Placeholder: "sk-..."},
				},
			},
		},
		Models:         buildOpenAICatalog(),
		FamilyInferrer: inferOpenAIWire,
		// Unknown OpenAI-compatible models default to 64K output (#338).
		// Catalogued models still resolve to their exact caps first.
		DefaultMaxOutputTokens: 64000,
		// OpenAI's chat-completions endpoint supports function calling on
		// gpt-4o, gpt-4o-mini, gpt-4.1, gpt-4.1-mini. Reasoning models
		// (o3, o4-mini) do not expose tool_use through Converse-style
		// function calling today — tool-dependent callers must pick a
		// non-reasoning model or accept a no-tool fallback.
		SupportsTools: true,
		// Chat honours ChatRequest.ResponseFormat via OpenAI's
		// response_format json_schema (non-strict, so open-ended objects
		// in the schema stay expressible).
		SupportsStructuredOutput: true,
		// A text-only model rejects image parts, and a base_url can point
		// this provider at anything, so only a catalog row that says so
		// counts; the image_input config field covers the rest.
		ImageInput: func(model string, _ gollm.ProviderConfig) bool {
			meta, ok := gollm.GetProviderMeta(providerName)
			return ok && meta.ImageInputFor(model)
		},
	})
}

// OpenAIProvider implements llm.Provider using the OpenAI chat completions API.
type OpenAIProvider struct {
	apiKey  string
	model   string
	baseURL string
	client  *http.Client
}

// NewOpenAIProvider creates a new OpenAI LLM provider. A zero or
// negative timeout falls back to openaiDefaultTimeout so callers that
// don't care (mainly tests) don't have to think about it. It uses Go's
// default transport (system trust store); for custom TLS build the
// client with gollm.HTTPClientFor and use NewOpenAIProviderWithClient.
func NewOpenAIProvider(apiKey, model, baseURL string, timeout time.Duration) *OpenAIProvider {
	if timeout <= 0 {
		timeout = openaiDefaultTimeout
	}
	return NewOpenAIProviderWithClient(apiKey, model, baseURL, &http.Client{Timeout: timeout})
}

// NewOpenAIProviderWithClient creates a provider using a caller-supplied
// *http.Client. The factory uses this to inject a client whose transport
// trusts a per-project custom CA or skips verification (gollm.HTTPClientFor).
// A nil client falls back to a default client with openaiDefaultTimeout.
func NewOpenAIProviderWithClient(apiKey, model, baseURL string, client *http.Client) *OpenAIProvider {
	if baseURL == "" {
		baseURL = defaultBaseURL
	}
	if client == nil {
		client = &http.Client{Timeout: openaiDefaultTimeout}
	}
	return &OpenAIProvider{
		apiKey:  apiKey,
		model:   model,
		baseURL: baseURL,
		client:  client,
	}
}

// Validate checks that the API key is valid by listing models.
// GET /v1/models — no token cost.
func (p *OpenAIProvider) Validate(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, "GET", p.baseURL+"/models", nil)
	if err != nil {
		return fmt.Errorf("openai: failed to create request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+p.apiKey)

	resp, err := p.client.Do(req)
	if err != nil {
		return fmt.Errorf("openai: request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		return fmt.Errorf("openai: validation failed (status %d): %s", resp.StatusCode, string(body))
	}
	return nil
}

// Chat sends a conversation to OpenAI and returns the response.
func (p *OpenAIProvider) Chat(ctx context.Context, req gollm.ChatRequest) (*gollm.ChatResponse, error) {
	// reasoning_effort survives only for a model the catalog positively
	// identifies as a reasoning model. Everything else is dropped: a
	// catalogued non-reasoning model rejects the field outright, and an
	// UNKNOWN model is dropped too — the set of targets whose capability
	// cannot be known is open (a customer-chosen deployment id, a managed
	// gateway's per-organisation alias), so there is no denial list that
	// covers it and a guess collects a 400. Omitting it there costs
	// nothing: the model applies its own default.
	//
	// The consequence is worth knowing before relying on this field: an
	// effort set by a caller does NOT cross an opaque hop. See
	// NormalizeReasoningEffort, whose doc explains why, including the two
	// rounds of trying it the other way.
	//
	// "Thinking off" is the exception that has to be read first: it is not a
	// reasoning_effort value, so normalising would clear it, and a Qwen 3
	// route is exactly the uncatalogued target it exists for.
	effort := req.ReasoningEffort
	req = gollm.NormalizeReasoningEffort(providerName, p.model, req)
	body := openaicompat.BuildRequestBody(p.model, req)
	openaicompat.ApplyThinkingOff(&body, p.model, effort)

	jsonBody, err := json.Marshal(body)
	if err != nil {
		return nil, fmt.Errorf("openai: failed to marshal request: %w", err)
	}

	httpReq, err := http.NewRequestWithContext(ctx, "POST", p.baseURL+"/chat/completions", bytes.NewReader(jsonBody))
	if err != nil {
		return nil, fmt.Errorf("openai: failed to create request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+p.apiKey)
	// Who and what the call is for, when it goes to the DecisionBox AI
	// gateway (and only then — the key decides).
	gollm.SetCallAttributionHeaders(ctx, httpReq.Header, p.apiKey)

	httpResp, err := p.client.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("openai: request failed: %w", err)
	}
	defer httpResp.Body.Close()

	respBody, err := io.ReadAll(httpResp.Body)
	if err != nil {
		return nil, fmt.Errorf("openai: failed to read response: %w", err)
	}

	if httpResp.StatusCode != http.StatusOK {
		if apiErr := openaicompat.ExtractAPIError(respBody); apiErr != nil {
			return nil, fmt.Errorf("openai: API error (%d): %s - %s", httpResp.StatusCode, apiErr.Type, apiErr.Message)
		}
		return nil, fmt.Errorf("openai: API error (%d): %s", httpResp.StatusCode, string(respBody))
	}

	resp, err := openaicompat.ParseResponseBody(respBody)
	if err != nil {
		return nil, fmt.Errorf("openai: %w", err)
	}
	return resp, nil
}
