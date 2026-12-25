# Providers

Providers are DecisionBox's plugin system for external services. Instead of hardcoding support for specific LLMs, warehouses, or secret managers, DecisionBox defines interfaces and lets provider packages implement them.

## The Pattern

All three provider types follow the same pattern:

1. **Interface** — Defined in `libs/go-common/` (e.g., `llm.Provider`)
2. **Registry** — Central map of name → factory function
3. **Registration** — Provider packages call `Register()` in their `init()` function
4. **Selection** — Services create providers by name at runtime

```go
// 1. Interface (libs/go-common/llm/provider.go)
type Provider interface {
    Chat(ctx context.Context, req ChatRequest) (*ChatResponse, error)
    Validate(ctx context.Context) error
}

// 2. Registry (libs/go-common/llm/registry.go)
func Register(name string, factory ProviderFactory) { ... }
func NewProvider(name string, cfg ProviderConfig) (Provider, error) { ... }

// 3. Registration (providers/llm/claude/provider.go)
func init() {
    gollm.RegisterWithMeta("claude", func(cfg gollm.ProviderConfig) (gollm.Provider, error) {
        return NewClaudeProvider(ClaudeConfig{
            APIKey: cfg["credentials_json"],
            Model:  cfg["model"],
        })
    }, ProviderMeta())
}

// 4. Selection (services/agent/agentserver/agentserver.go)
import _ "github.com/decisionbox-io/decisionbox/providers/llm/claude"

provider, err := gollm.NewProvider("claude", gollm.ProviderConfig{
    "credentials_json": apiKey,
    "model":            "claude-sonnet-4-6",
})
```

The blank import (`import _ "..."`) triggers the `init()` function which registers the provider. The service then creates it by name.

## Provider Metadata

Each provider registers metadata alongside its factory function. This metadata powers the dashboard's dynamic forms — no hardcoded provider lists.

```go
// import gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"

gollm.RegisterWithMeta("claude", factory, gollm.ProviderMeta{
    Name:        "Claude (Anthropic)",
    Description: "Anthropic Claude API - direct access",
    ConfigFields: []gollm.ConfigField{
        // Non-secret project config. Persisted into `project.llm.config`.
        {Key: "model", Label: "Model", Required: true, Type: "string", Default: "claude-sonnet-4-6"},
    },
    AuthMethods: []gollm.AuthMethod{
        // Credentials. The dashboard stores `credentials_json` as a
        // project-scoped secret (`llm-credentials`), not in
        // `project.llm.config`.
        {
            ID:          "api_key",
            Name:        "API Key",
            Description: "Anthropic Claude API key.",
            Fields: []gollm.ConfigField{
                {Key: "credentials_json", Label: "API Key", Required: true, Type: "credential", Placeholder: "sk-ant-..."},
            },
        },
    },
    Models: []gollm.ModelEntry{
        {
            ID:              "claude-opus-4-7",
            Aliases:         []string{"opus-4-7"},
            DisplayName:     "Claude Opus 4.7",
            Wire:            gollm.WireAnthropic,
            MaxOutputTokens: 128000,
            Pricing:         gollm.TokenPricing{InputPerMillion: 5.0, OutputPerMillion: 25.0},
        },
        {
            ID:              "claude-sonnet-4-6",
            Aliases:         []string{"sonnet-4-6"},
            DisplayName:     "Claude Sonnet 4.6",
            Wire:            gollm.WireAnthropic,
            MaxOutputTokens: 64000,
            Pricing:         gollm.TokenPricing{InputPerMillion: 3.0, OutputPerMillion: 15.0},
        },
    },
    DefaultMaxOutputTokens: 16384,
    SupportsTools:          true,
})
```

The API returns this metadata via `GET /api/v1/providers/llm` and `GET /api/v1/providers/warehouse`. The dashboard renders dynamic configuration forms from the `ConfigFields` array — no UI code changes needed when a new provider is added.

Each `ModelEntry` is the single source of truth for the model's wire format, output-token cap, list pricing, and dashboard display name. **`Aliases`** lets one entry be reached by many ID strings — used to capture every cloud-side variant of the same underlying model. On Bedrock for example a single Opus 4.7 entry has its canonical `anthropic.claude-opus-4-7-v1:0` plus 21 aliases covering every cross-region inference profile (`us.` / `eu.` / `apac.` / `jp.` / `au.` / `global.`), every Bedrock version-suffix variant (`-v1:0`, `-v1`, no suffix), and the family-only short forms (`claude-opus-4-7`, `opus-4-7`).

The agent uses `gollm.GetMaxOutputTokens(providerName, model)` to cap completions at the model's published output limit. The lookup walks the catalog matching against ID and aliases; misses fall back to `DefaultMaxOutputTokens`, then to a global 8192 floor.

The dashboard combobox shows one row per canonical ID — aliases stay internal to the resolver so the picker isn't doubled.

## Three Provider Types

### LLM Providers

**Interface:** `llm.Provider` — Two methods: `Chat(ctx, request) → response` and `Validate(ctx) → error`

**Purpose:** Send prompts to an AI model and get text responses.
`Validate` checks credentials and model access using lightweight API calls (e.g., list models) without consuming tokens.
Used by the "Test Connection" button in the dashboard.

| Provider | ID | Auth | Models |
|----------|----|------|--------|
| Anthropic Claude | `claude` | API key | claude-sonnet-4-6, claude-opus-4-6, claude-haiku-4-5 |
| OpenAI | `openai` | API key | gpt-5, gpt-4.1, gpt-4o, o3, o4-mini |
| Ollama | `ollama` | None (local) | Any model: llama3.1, qwen2.5, mistral, etc. |
| Google Vertex AI | `vertex-ai` | GCP ADC | Gemini, Claude, Llama/Qwen/DeepSeek/Mistral MaaS |
| AWS Bedrock | `bedrock` | AWS credentials | Claude, Grok, Qwen, DeepSeek, Mistral, Llama |
| Azure AI Foundry | `azure-foundry` | API key | Claude, GPT-5/4.1/4o, Mistral |
| LiteLLM | `litellm` | API key (optional) | Any model the proxy routes (OpenAI-compatible; live `/v1/models` listing) |

### Model catalog and wire dispatch

Cloud providers (Bedrock, Vertex AI, Azure AI Foundry) serve many models behind a single endpoint — but different model families speak different wire formats. Each provider owns its catalog inline as `ProviderMeta.Models []ModelEntry`:

- Every shipped model is registered with its **wire** (`WireAnthropic`, `WireOpenAICompat`, or `WireGoogleNative`), max output tokens, list pricing, and aliases.
- Provider `Chat()` calls `meta.ResolveWire(model, wireOverride)` which walks the catalog (canonical ID + aliases), then falls back to project-level `llm.config.wire_override`, then to a per-provider `FamilyInferrer` (prefix table) for newly-released models in known families. No pattern matching on model names in the dispatch path.
- Models that miss every tier return an actionable error naming the provider, the model, and the supported wires for that cloud.

Shared helpers live alongside the catalog:

- `libs/go-common/llm/openaicompat` — request/response types + typed `APIError` for any provider speaking the OpenAI `/chat/completions` wire. Used by `openai`, `azure-foundry` (OpenAI path), `bedrock` (non-Anthropic path), and `vertex-ai` (MaaS path).
- `libs/go-common/llm/anthropicwire` — the Anthropic Messages pieces shared by `claude`, `bedrock`, `vertex-ai` and `azure-foundry`: prompt-cache breakpoints, the tool-choice mapping, and usage conversion including cache read / write tokens.

Catalog entries also carry capability flags the dispatch path reads instead of matching model names: `Reasoning` (the model thinks by default) and `RejectsForcedToolChoice` (Claude Opus 5.5 / Sonnet 5.5 — a forced tool choice is relaxed to `auto` plus an instruction), and Claude entries carry prompt-cache prices next to their list price.

Adding a new model to an existing cloud is a single `ModelEntry` in the provider's `catalog.go` — no provider code change. See [Adding LLM Providers](../guides/adding-llm-providers.md#adding-a-new-model-to-an-existing-cloud).

**Location:** `providers/llm/{provider-name}/`

**Config:** Passed as `map[string]string`. Common fields:
- `credentials_json` — API key (Claude, OpenAI) or other credential payload
- `model` — Model identifier
- `timeout_seconds` — Per-call timeout (default: `LLM_TIMEOUT` env var; provider fallback is 60s for Claude direct API and 300s for OpenAI / Ollama / Bedrock / Vertex / Azure Foundry)
- Provider-specific: `project_id` + `location` (Vertex AI), `region` (Bedrock), `host` (Ollama), `base_url` (LiteLLM)
- `tls_ca_cert` / `tls_skip_verify` — Custom TLS for a private-CA HTTPS endpoint (LiteLLM, OpenAI, Ollama, Azure Foundry, Vertex AI). See [Custom TLS (private CA)](../guides/configuring-llm.md#custom-tls-private-ca).
- `max_input_tokens` — Manual context-window override (positive integer). Wins over the catalog and the default when set — for a custom or proxied model (e.g. a LiteLLM route) whose real window DecisionBox cannot infer. Surfaced in the dashboard as "Context window override (tokens)".
- `max_output_tokens` — Manual output-token cap (positive integer). Providers clamp each request's `max_tokens` to it — for a custom or proxied model whose real output limit is below the default (e.g. `qwen3-32b` caps output at 32768). Surfaced as "Max output tokens override".
- `prompt_cache` — Prompt caching on Claude models (claude, bedrock, vertex-ai, azure-foundry); on unless `"false"`. See [Prompt caching and Claude 5.x](../guides/configuring-llm.md#prompt-caching-and-claude-5x).

**Unknown-model defaults:** a model that matches no catalog entry (and no per-provider default) resolves to **128K input / 64K output** tokens, so budgeting and long-form generations use a modern window rather than a stale floor.

See [Adding LLM Providers](../guides/adding-llm-providers.md) to implement your own.

### Warehouse Providers

**Interface:** `warehouse.Provider` — Query execution, table listing, schema inspection.

**Purpose:** Execute SQL queries against a data warehouse (read-only).

| Provider | ID | Auth Methods | SQL Dialect |
|----------|----|-------------|-------------|
| Google BigQuery | `bigquery` | ADC, Service Account Key | BigQuery Standard SQL |
| Amazon Redshift | `redshift` | IAM Role, Access Keys, Assume Role | PostgreSQL-compatible |
| Snowflake | `snowflake` | Password, Key Pair (JWT) | Snowflake SQL |
| PostgreSQL | `postgres` | Password, Connection String | PostgreSQL |
| Databricks | `databricks` | PAT, OAuth M2M | Databricks SQL |
| Microsoft SQL Server | `mssql` | SQL Login, Connection String | T-SQL (SQL Server 2016+, Azure SQL) |

Each provider also declares a short dialect label as `ProviderMeta.Dialect` (`BigQuery Standard SQL`, `Snowflake SQL`, `PostgreSQL`, `Amazon Redshift SQL`, `Databricks SQL`, `T-SQL`), readable by slug via `GetProviderMeta(slug)` / `RegisteredProvidersMeta()` (and the `GET /api/v1/providers/warehouse` listing) without constructing a provider. This is the clean display label — distinct from the "SQL Dialect" column above, which carries extra qualifiers — and from `SQLDialect()`, which returns the verbose, prompt-oriented description.

**Location:** `providers/warehouse/{provider-name}/`

**Interface methods:**

| Method | Purpose |
|--------|---------|
| `Query(ctx, sql, params)` | Execute a SQL query, return rows |
| `ListTables(ctx)` | List all tables in default dataset |
| `ListTablesInDataset(ctx, dataset)` | List tables in a specific dataset |
| `GetTableSchema(ctx, table)` | Get column names, types, nullable |
| `GetTableSchemaInDataset(ctx, dataset, table)` | Get schema for a specific dataset.table |
| `GetDataset()` | Return default dataset name |
| `SQLDialect()` | Return SQL dialect description (rendered into exploration / verification prompts via the `{{DIALECT}}` placeholder so the LLM emits dialect-correct SQL on the first try). |
| `QuoteRef(parts...)` | Return a dialect-correct fully-qualified identifier (e.g. `` `dataset`.`table` `` for BigQuery / Databricks, `"dataset"."table"` for PostgreSQL / Redshift / Snowflake, `[dataset].[table]` for SQL Server). Used by the orchestrator to render `{{REF:tablename}}` placeholders in prompts, by `schema_discovery.go`'s fallback sample query, and by the insight validator to render example table refs. Each part is quoted individually with the dialect's native delimiter; the helper `warehouse.QuotePartsWith(open, close, parts)` colocated in `provider.go` is the recommended implementation. |
| `SQLFixPrompt()` | Return warehouse-specific SQL fix instructions. The template must declare the `{{DATASET}}`, `{{ORIGINAL_SQL}}`, `{{ERROR_MESSAGE}}`, `{{SCHEMA_INFO}}`, `{{FILTER}}`, and `{{CONVERSATION_HISTORY}}` placeholders, plus a conditional `{{#VERIFICATION_CONTEXT}}…{{/VERIFICATION_CONTEXT}}` block carrying any warehouse-specific phrasing of the column-grounding rule (the section is stripped from the rendered prompt when the validator-side fixer call passes empty `FixOpts`). The provider's `provider_test.go` should assert all these markers are present so a missed template never silently strips column grounding for that warehouse. |
| `ValidateReadOnly(ctx)` | Verify read-only access works |
| `ValidateSQL(ctx, sql)` | Ask the warehouse to compile a SQL statement without executing it. Each provider routes through its native compile-only path — BigQuery `QueryConfig.DryRun = true`, PostgreSQL / Redshift / Databricks `EXPLAIN <sql>`, Snowflake `EXPLAIN USING TEXT <sql>`, SQL Server `SET NOEXEC ON; <sql>; SET NOEXEC OFF;` — so the dialect-owner decides whether the statement parses, resolves names, and compiles. Implementations must NOT execute the statement; read-only enforcement remains `ValidateReadOnly`'s responsibility. |
| `HealthCheck(ctx)` | Check warehouse connectivity |
| `Close()` | Clean up connections |

**Query language and shape are separate.** `Capability.Shape` says whether a source has tables (`entities`) or is a metric/dimension `cube`; `Capability.QueryLanguage` says whether its queries are SQL. A source can have tables and still not be queried in SQL. `warehouse.NonSQLLanguageOf(slug)` answers the language question from the registry, and every prompt surface branches on it rather than on shape:

| | SQL | Not SQL |
|---|---|---|
| **entities** (tables) | every warehouse | e.g. a BI tool's app: tables, `lookup_schema` and sampling apply; queries in the source's own language |
| **cube** (no tables) | — | e.g. a web-analytics property: no tables, `search_tables` lists its metrics and dimensions |

A non-SQL source may declare `Capability.QueryGuide`, a short reference for its request format that is shown beside the language name wherever a model writes a query.

**Optional capabilities:**

| Interface | Purpose |
|-----------|---------|
| `QueryRunner` | Run a query in the source's own language (a non-SQL source implements it; SQL providers are adapted by `AsQueryRunner`). |
| `SampleQueryBuilder` | Build a "sample N rows" query in the source's language; found through middleware with `SampleQueryBuilderOf`. |
| `RowCapInspector` / `RowOffsetInspector` | Read the row cap / offset a query carries, so a capped or paged result is reported as such. |
| `CatalogSource` | Describe a source with no tables by its catalog of metrics and dimensions; indexed instead of tables. |
| `DefinitionSource` | The source's own named measures and dimensions with their formulas, each with the tables it reads; indexed beside its tables and returned by `search_tables` with their kind while every table it reads is in scope. |

See [Adding Warehouse Providers](../guides/adding-warehouse-providers.md) to implement your own.

### Secret Providers

**Interface:** `secrets.Provider` — Get, Set, List secrets (no Delete).

**Purpose:** Store and retrieve encrypted per-project secrets (API keys, credentials).

| Provider | ID | Auth | Storage |
|----------|----|------|---------|
| MongoDB (default) | `mongodb` | Encryption key env var | Encrypted MongoDB collection |
| Google Cloud | `gcp` | GCP ADC | GCP Secret Manager |
| AWS | `aws` | AWS credentials | AWS Secrets Manager |
| Azure | `azure` | Azure DefaultAzureCredential | Azure Key Vault |

**Location:** `providers/secrets/{provider-name}/`

**Interface methods:**

| Method | Purpose |
|--------|---------|
| `Get(ctx, projectID, key)` | Retrieve a secret value |
| `Set(ctx, projectID, key, value)` | Create or update a secret |
| `List(ctx, projectID)` | List secret keys with masked values |

**Design decisions:**
- **No Delete** — Secrets are removed manually via cloud console, CLI, or direct database access. This is intentional: preventing accidental deletion via API.
- **Per-project scoping** — All secrets are namespaced by `{namespace}/{projectID}/{key}`. The namespace (default: `decisionbox`) prevents conflicts in shared cloud accounts.
- **Masked listing** — `List()` returns keys with masked values (first 6 + last 4 characters with `***` in between). Full values are never returned via the API.

See [Adding Secret Providers](../guides/adding-secret-providers.md) to implement your own.

## How Services Use Providers

### Agent

The agent imports all providers and selects based on project configuration:

```go
// services/agent/agentserver/agentserver.go

// Import all providers (triggers init() registration)
import (
    _ "github.com/decisionbox-io/decisionbox/providers/llm/claude"
    _ "github.com/decisionbox-io/decisionbox/providers/llm/openai"
    _ "github.com/decisionbox-io/decisionbox/providers/llm/ollama"
    _ "github.com/decisionbox-io/decisionbox/providers/llm/vertex-ai"
    _ "github.com/decisionbox-io/decisionbox/providers/llm/bedrock"
    _ "github.com/decisionbox-io/decisionbox/providers/llm/azure-foundry"
    _ "github.com/decisionbox-io/decisionbox/providers/warehouse/bigquery"
    _ "github.com/decisionbox-io/decisionbox/providers/warehouse/redshift"
    _ "github.com/decisionbox-io/decisionbox/providers/secrets/mongodb"
    _ "github.com/decisionbox-io/decisionbox/providers/secrets/gcp"
    _ "github.com/decisionbox-io/decisionbox/providers/secrets/aws"
    _ "github.com/decisionbox-io/decisionbox/providers/secrets/azure"
)

// Create providers from project config
secretProv, _ := secrets.NewProvider(secretsCfg)
apiKey, _ := secretProv.Get(ctx, projectID, "llm-credentials")

llmProv, _ := gollm.NewProvider(project.LLM.Provider, gollm.ProviderConfig{
    "credentials_json": apiKey,
    "model":            project.LLM.Model,
})

whProv, _ := warehouse.NewProvider(project.Warehouse.Provider, warehouse.ProviderConfig{
    "project_id": project.Warehouse.ProjectID,
    "dataset":    project.Warehouse.Datasets[0],
})
```

### API

The API imports providers for two reasons:
1. **Metadata** — Returns provider lists with config fields for the dashboard
2. **Pricing** — Seeds default pricing from provider registrations

```go
// services/api/apiserver/apiserver.go
import (
    _ "github.com/decisionbox-io/decisionbox/providers/llm/claude"
    // ... same imports as agent
)

// GET /api/v1/providers/llm returns:
// [
//   { "id": "claude", "name": "Claude (Anthropic)",
//     "config_fields": [{"key": "api_key", ...}, {"key": "model", ...}],
//     "default_pricing": {"claude-sonnet-4": {"input_per_million": 3.0, ...}} },
//   { "id": "openai", ... },
//   ...
// ]
```

## Middleware Hooks

In addition to providers, DecisionBox exposes two middleware registration hooks for wrapping existing functionality:

### Warehouse Middleware

Wraps the warehouse `Provider` with custom logic that intercepts calls like `ListTables`, `GetTableSchema`, and `Query`.

```go
warehouse.RegisterMiddleware("my-plugin", func(p warehouse.Provider) warehouse.Provider {
    return &myWrapper{inner: p}
})
```

The agent applies all registered middleware after creating the warehouse provider via `warehouse.ApplyMiddleware(provider)`.

Use cases: query logging, access controls, cost tracking, result redaction.

A wrapper only has to satisfy `Provider`, so it erases every optional capability of the provider it wraps unless it re-declares it. Expose `Unwrap() warehouse.Provider` returning the wrapped provider: `warehouse.FindCapability` walks that chain to reach capabilities that run nothing (the sample builder, the row-cap and row-offset inspectors, business definitions). Execution never goes through `Unwrap` — `AsQueryRunner` deliberately does not unwrap — so the wrapper's own `Query` / `RunQuery` stays the only way a query runs. When a wrapper changes a `QueryResult`, keep its `Quality` caveats.

### HTTP Middleware

Wraps all API HTTP requests with custom handlers.

```go
apiserver.RegisterGlobalMiddleware(func(next http.Handler) http.Handler {
    return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
        // pre-processing
        next.ServeHTTP(w, r)
        // post-processing
    })
})
```

The API server applies all registered middleware via `apiserver.ApplyGlobalMiddlewares(handler)`.

Use cases: request logging, custom authentication, route interception.

### Project Context

Warehouse middleware can access the project ID via context helpers:

```go
// Set by the agent before calling provider methods
ctx = warehouse.WithProjectID(ctx, projectID)

// Read by middleware in provider method implementations
projectID := warehouse.ProjectIDFromContext(ctx)
```

### Custom Builds

To use middleware hooks, create a custom binary that imports your middleware package and calls the exported `Run()` function:

```go
package main

import (
    _ "my-org/my-plugin" // registers middleware via init()
    "github.com/decisionbox-io/decisionbox/services/agent/agentserver"
)

func main() {
    agentserver.Run() // or apiserver.Run() for the API
}
```

## Adding a New Provider

To add support for a new LLM, warehouse, or secret manager:

1. Create a package in the appropriate `providers/` directory
2. Implement the interface
3. Register with metadata in `init()`
4. Import in agent + API `main.go`
5. Write tests

No other code changes needed — the dashboard automatically shows the new provider in dropdowns and renders config forms from metadata.

See the implementation guides:
- [Adding LLM Providers](../guides/adding-llm-providers.md)
- [Adding Warehouse Providers](../guides/adding-warehouse-providers.md)
- [Adding Secret Providers](../guides/adding-secret-providers.md)

## Next Steps

- [Prompts](prompts.md) — Template variables and prompt customization
- [Domain Packs](domain-packs.md) — How domain-specific analysis works
- [Architecture](architecture.md) — System overview
