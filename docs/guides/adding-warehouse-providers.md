# Adding Warehouse Providers

This guide shows how to add support for a new SQL data warehouse (e.g., Snowflake, PostgreSQL, Databricks).

## Interface

```go
// libs/go-common/warehouse/provider.go
type Provider interface {
    Query(ctx context.Context, query string, params map[string]interface{}) (*QueryResult, error)
    ListTables(ctx context.Context) ([]string, error)
    ListTablesInDataset(ctx context.Context, dataset string) ([]string, error)
    GetTableSchema(ctx context.Context, table string) (*TableSchema, error)
    GetTableSchemaInDataset(ctx context.Context, dataset, table string) (*TableSchema, error)
    GetDataset() string
    SQLDialect() string
    QuoteRef(parts ...string) string
    SQLFixPrompt() string
    ValidateReadOnly(ctx context.Context) error
    ValidateSQL(ctx context.Context, sql string) error
    HealthCheck(ctx context.Context) error
    Close() error
}
```

### Method Details

| Method | Purpose | Notes |
|--------|---------|-------|
| `Query` | Execute a SQL SELECT query | Return rows as `[]map[string]interface{}`. Must be read-only. |
| `ListTables` | List tables in default dataset | Return fully qualified names (e.g., `dataset.table`) |
| `ListTablesInDataset` | List tables in a specific dataset | For multi-dataset projects |
| `GetTableSchema` | Get column definitions | Return column name, normalized type, nullable |
| `GetTableSchemaInDataset` | Get schema for dataset.table | For multi-dataset projects |
| `GetDataset` | Return default dataset name | Used in prompts |
| `SQLDialect` | Return SQL dialect description | E.g., `"PostgreSQL 15"`, `"Snowflake SQL"`. Rendered into exploration / verification prompts via `{{DIALECT}}` so the LLM emits SQL the warehouse accepts on the first try. |
| `QuoteRef` | Return a dialect-correct fully-qualified identifier | Quote each part with the dialect's native delimiter and join with dots: BigQuery / Databricks use backticks, PostgreSQL / Redshift / Snowflake use double quotes, SQL Server uses square brackets. Delegate to the colocated helper `warehouse.QuotePartsWith(open, close, parts)`. Used by the orchestrator to render `{{REF:table}}` placeholders in prompts. |
| `SQLFixPrompt` | Return warehouse-specific SQL fix prompt | Instructions for the AI to fix SQL errors |
| `ValidateReadOnly` | Verify read access works | Run a simple query to confirm connectivity |
| `ValidateSQL` | Compile a SQL statement without executing it | Route through the warehouse's native compile-only path: `EXPLAIN <sql>` on Postgres-family / Databricks / Redshift, `EXPLAIN USING TEXT <sql>` on Snowflake, `QueryConfig.DryRun = true` on BigQuery, `SET NOEXEC ON; <sql>; SET NOEXEC OFF;` on SQL Server. Reject empty / whitespace SQL at the boundary. Wrap the warehouse's own error with a `"<provider>: validate SQL: %w"` prefix so callers see the underlying message alongside the routing context. Must NOT execute the statement — read-only enforcement remains `ValidateReadOnly`'s concern. |
| `HealthCheck` | Quick connectivity check | Used by health endpoints |
| `Close` | Clean up connections | Called on shutdown |

### Return Types

**QueryResult:**
```go
type QueryResult struct {
    Columns []string
    Rows    []map[string]interface{}
}
```

**TableSchema:**
```go
type TableSchema struct {
    Name    string
    Columns []ColumnSchema
    RowCount int64
}

type ColumnSchema struct {
    Name     string
    Type     string  // Normalized: STRING, INT64, FLOAT64, BOOL, TIMESTAMP, DATE, BYTES, RECORD
    Nullable bool
}
```

**Type normalization:** Convert warehouse-native types to normalized types:
- `VARCHAR`, `TEXT`, `CHAR` → `STRING`
- `INT`, `INTEGER`, `BIGINT`, `SMALLINT` → `INT64`
- `FLOAT`, `DOUBLE`, `DECIMAL`, `NUMERIC` → `FLOAT64`
- `BOOLEAN` → `BOOL`
- `TIMESTAMP`, `TIMESTAMPTZ`, `DATETIME` → `TIMESTAMP`
- `DATE` → `DATE`

## Step 1: Create the Package

```bash
mkdir -p providers/warehouse/snowflake
cd providers/warehouse/snowflake
go mod init github.com/decisionbox-io/decisionbox/providers/warehouse/snowflake
```

## Step 2: Implement the Provider

```go
// providers/warehouse/snowflake/provider.go
package snowflake

import (
    "context"
    "fmt"

    gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

func init() {
    gowarehouse.RegisterWithMeta("snowflake", func(cfg gowarehouse.ProviderConfig) (gowarehouse.Provider, error) {
        account := cfg["account"]
        if account == "" {
            return nil, fmt.Errorf("snowflake: account is required")
        }

        // Apply authentication based on selected method.
        // cfg["credentials_json"] is populated by the agent from the secret provider.
        // cfg["auth_method"] is the ID selected by the user in the dashboard.
        creds := cfg["credentials_json"]
        switch cfg["auth_method"] {
        case "key_pair":
            // Parse PEM key and configure JWT auth
        case "password", "":
            // Use creds as password
        default:
            return nil, fmt.Errorf("snowflake: unsupported auth method %q", cfg["auth_method"])
        }

        return &SnowflakeProvider{
            account:   account,
            warehouse: cfg["warehouse"],
            database:  cfg["database"],
            schema:    cfg["dataset"],
        }, nil
    }, gowarehouse.ProviderMeta{
        Name:        "Snowflake",
        Description: "Snowflake cloud data warehouse",
        Dialect:     "Snowflake SQL", // short label, available by slug without instantiating the provider
        ConfigFields: []gowarehouse.ConfigField{
            {Key: "account", Label: "Account", Required: true, Type: "string", Placeholder: "myorg-myaccount"},
            {Key: "warehouse", Label: "Warehouse", Required: true, Type: "string", Default: "COMPUTE_WH"},
            {Key: "database", Label: "Database", Required: true, Type: "string"},
            {Key: "dataset", Label: "Schema", Required: true, Type: "string", Default: "PUBLIC"},
        },
        AuthMethods: []gowarehouse.AuthMethod{
            {
                ID: "password", Name: "Username / Password",
                Fields: []gowarehouse.ConfigField{
                    {Key: "credentials", Label: "Password", Required: true, Type: "credential"},
                },
            },
            {
                ID: "key_pair", Name: "Key Pair (JWT)",
                Description: "RSA private key authentication.",
                Fields: []gowarehouse.ConfigField{
                    {Key: "credentials", Label: "PEM Private Key", Required: true, Type: "credential"},
                },
            },
        },
        DefaultPricing: &gowarehouse.WarehousePricing{
            CostModel: "per_second",
        },
    })
}

type SnowflakeProvider struct {
    account   string
    warehouse string
    database  string
    schema    string
    // Add your client here
}

func (p *SnowflakeProvider) Query(ctx context.Context, query string, params map[string]interface{}) (*gowarehouse.QueryResult, error) {
    // Execute query, return results
    // IMPORTANT: Only allow SELECT queries (read-only)
    return nil, fmt.Errorf("not implemented")
}

func (p *SnowflakeProvider) ListTables(ctx context.Context) ([]string, error) {
    // SELECT table_name FROM information_schema.tables WHERE table_schema = ...
    return nil, fmt.Errorf("not implemented")
}

func (p *SnowflakeProvider) ListTablesInDataset(ctx context.Context, dataset string) ([]string, error) {
    return p.ListTables(ctx) // If single-schema, delegate
}

func (p *SnowflakeProvider) GetTableSchema(ctx context.Context, table string) (*gowarehouse.TableSchema, error) {
    // SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = ...
    // Normalize types to STRING, INT64, FLOAT64, BOOL, TIMESTAMP, DATE
    return nil, fmt.Errorf("not implemented")
}

func (p *SnowflakeProvider) GetTableSchemaInDataset(ctx context.Context, dataset, table string) (*gowarehouse.TableSchema, error) {
    return p.GetTableSchema(ctx, table)
}

func (p *SnowflakeProvider) GetDataset() string {
    return p.schema
}

func (p *SnowflakeProvider) SQLDialect() string {
    return "Snowflake SQL"
}

func (p *SnowflakeProvider) QuoteRef(parts ...string) string {
    // Snowflake double-quotes identifiers; quoting preserves the exact case
    // the catalog stores. Compose from the shared helper.
    return gowarehouse.QuotePartsWith(`"`, `"`, parts)
}

func (p *SnowflakeProvider) SQLFixPrompt() string {
    return `When fixing SQL for Snowflake:
- Use double quotes for identifiers with special characters
- LIMIT goes at the end (no TOP)
- Date functions: DATEADD, DATEDIFF, DATE_TRUNC
- String functions: LIKE (case-sensitive), ILIKE (case-insensitive)
- Use :: for type casting (e.g., column::DATE)
`
}

func (p *SnowflakeProvider) ValidateReadOnly(ctx context.Context) error {
    _, err := p.Query(ctx, "SELECT 1", nil)
    return err
}

func (p *SnowflakeProvider) HealthCheck(ctx context.Context) error {
    return p.ValidateReadOnly(ctx)
}

func (p *SnowflakeProvider) Close() error {
    // Close connections
    return nil
}
```

### SQL Fix Prompt

The `SQLFixPrompt()` is crucial. When the AI writes invalid SQL, the agent feeds the error + your fix prompt to the LLM for correction. Include:
- Warehouse-specific syntax rules
- Common mistakes and their corrections
- Type casting syntax
- Date function differences

## Reading every table's columns in one round trip (`ColumnLister`)

Optional, and worth implementing for any source that can do it.

An index run begins by asking whether the source's structure has changed since the last index — because when it has not, the run can keep the existing index instead of buying every table description and embedding again. Answering that question by reading each table's columns in turn costs the same ~1,400 round trips the answer exists to avoid, so a source that can return them all in one statement should say so:

```go
func (p *YourProvider) ListColumns(ctx context.Context, dataset string) ([]gowarehouse.TableColumns, error)
```

Every `information_schema`-backed source already runs exactly this query per table with a table predicate; dropping the predicate makes it one query per dataset.

**The contract is that the bulk read returns EXACTLY what the per-table read returns**, and that is the whole correctness condition rather than a quality bar. A caller compares a bulk read against a structure recorded from the per-table path, so one extra or one missing table reads as a change that never stops being a change — nothing anybody does to the source reconciles them, and the symptom in production is a datasource that rebuilds its whole index on every run with no error anywhere. Three places that goes wrong:

- **The table set.** `information_schema.columns` describes views, materialised views and other objects your `ListTablesInDataset` excludes, and it excludes none of them. Join to `information_schema.tables` and apply the SAME predicate your table listing uses — which differs per source: `table_type = 'BASE TABLE'` on PostgreSQL, SQL Server and Snowflake, `table_type IN ('MANAGED','EXTERNAL')` on Databricks (Unity Catalog never says `BASE TABLE`), `NOT IN ('VIEW','MATERIALIZED VIEW')` on BigQuery (its table iterator keeps external tables and snapshots), and a name-prefix filter on Redshift.
- **The type names.** Run the same normaliser over the same raw value. Where a source has two metadata paths that spell types differently — BigQuery's `Table.Metadata` reports `INTEGER` where `INFORMATION_SCHEMA` reports `INT64` — translate, and reduce the parameterised forms one path spells out and the other does not (`ARRAY<T>`, `STRUCT<…>`, `NUMERIC(p,s)`).
- **Identifier folding.** If your per-table read upper-cases the dataset, so must this.

Do **not** return row counts: `TableColumns` has no field for one. The row count is the expensive half of a per-table metadata read on several sources (Redshift counts with a scan, Databricks needs its own statement) and it is not part of the structure — it changes on every load.

A source that does not implement this is walked table by table and gives the same answer, more slowly. A middleware that wraps providers must implement the capability itself to preserve it: `warehouse.AsColumnLister` is deliberately a plain type assertion and not `FindCapability`, because the bulk read executes against the source and reaching past a wrapper for it would bypass whatever that wrapper enforces.

## Sources whose queries are not SQL

A source can have real tables — listed, looked up, sampled and schema-indexed — and still be queried in its own language (a BI tool's app read through its engine, for example). Such a source is still a `Provider` registered with `RegisterWithMeta`; what differs:

- **Declare the language.** Set `Capability.QueryLanguage` (and the same string as `Dialect`) with `Shape: ShapeEntities`. `warehouse.NonSQLLanguageOf(slug)` then reports it, and every prompt that would tell the model "SQL" — Ask, exploration, validation, pack generation — names your language instead. A turn that reaches only SQL sources is unchanged.
- **Declare the format.** Set `Capability.QueryGuide` to a short reference for writing one query: the request's shape and the rules a model would otherwise guess. It is shown beside the language name wherever the model writes a query, so the first query is written in your format rather than learned from a failed one.
- **Implement `QueryRunner`.** `RunQuery`, `QueryLanguage` and `QueryFixPrompt` (return the same template from `SQLFixPrompt`). Carry the query as `NativeQuery.Text` so the repair loop can rewrite it; the fixer accepts a JSON request as well as SQL.
- **`ValidateSQL`** compiles a query in your language without executing it.
- **`SampleQueryBuilder`** returns a sample request in your language — the builder is "a read-only sample-N-rows request", not SQL-only. Schema discovery finds it through middleware (`SampleQueryBuilderOf`).
- **`RowCapInspector`** reads the row cap from your request, so a capped result is reported as capped.
- **`DefinitionSource`** (optional): if the source carries the customer's own named measures and dimensions, return them from `BusinessDefinitions`. They are indexed beside the tables and returned by `search_tables` with the kind `defined measure` / `defined dimension`. Set `Tables` to the tables each formula reads, each as its dataset and table name: a definition is indexed and returned only while all of them are, so a table left out of a project's scope does not come back through a formula over it. Unlike `CatalogSource`, which is indexed *instead of* tables, definitions are additive.
- **No tenant filter.** The executor enforces a tenant filter by checking the query text for its predicate, which it cannot do in your language, so it refuses every query on a non-SQL source that has one. Scope the source through its credential.
- **Table names.** The schema index keys a table as `dataset.table`; leave out of `ListTables` any table whose name would make that key ambiguous.

## Step 3: Register and Test

Same pattern as LLM providers:

1. Import in `services/agent/agentserver/agentserver.go` and `services/api/apiserver/apiserver.go`
2. Add `replace` directives in go.mod files
3. Update Dockerfiles with COPY line
4. Write unit tests (registration, config validation, type normalization)
5. Write integration tests (skip without credentials)
6. Add to Makefile test targets

## Checklist

- [ ] All 13 interface methods implemented, including `ValidateSQL`
- [ ] Type normalization (warehouse types → STRING, INT64, FLOAT64, etc.)
- [ ] System tables filtered from ListTables (e.g., `pg_*`, `information_schema`)
- [ ] SQLFixPrompt includes warehouse-specific SQL rules
- [ ] ConfigFields includes all connection config options
- [ ] AuthMethods declared with `type: "credential"` fields for secrets — **required**, and asserted by a test over every registered provider. The declaration is what tells the agent whether a datasource's stored credential is the identity it connects as: a method with a credential field (or an `authorization_code` flow) authenticates with what was stored, anything else authenticates as whatever the deployment already is. A provider that declares no methods records no identity, so its datasources rebuild their index on every run instead of risking the reuse of one built as somebody else.
- [ ] Factory uses `switch cfg["auth_method"]` with a `default` error case
- [ ] ProviderMeta includes DefaultPricing
- [ ] ProviderMeta declares a short `Dialect` label (e.g. `"Snowflake SQL"`, `"T-SQL"`) — a clean display label, distinct from `SQLDialect()`'s verbose prompt text, available by slug via `GetProviderMeta`
- [ ] Imported in agent + API, replace directives, Dockerfile COPY
- [ ] Unit tests: auth method registration, factory validation, unsupported method error
- [ ] Integration tests (skip without credentials, opt-in via `INTEGRATION_TEST_*` env vars)
- [ ] For a non-SQL source: `QueryLanguage` and `QueryGuide` declared, `QueryRunner`, `SampleQueryBuilder` and `RowCapInspector` implemented in that language (see above)
- [ ] `ColumnLister` implemented if the source can return every table's columns in one statement — with the SAME table predicate and type normalisation as the per-table read, and a test that asserts the two agree table-for-table and column-for-column (see above)

## Next Steps

- [Providers Concept](../concepts/providers.md) — Plugin architecture overview
- [Configuring Warehouses](configuring-warehouse.md) — How users set up warehouses
