# API Reference

> Base URL: `http://localhost:8080` (direct) or `http://localhost:3000/api` (via dashboard proxy)
>
> All endpoints return JSON. Error responses use `{"error": "message"}`.

## Health

### GET /health

Liveness probe. Returns immediately, does not check dependencies.

```bash
curl http://localhost:8080/health
```

```json
{"status": "ok"}
```

### GET /health/ready

Readiness probe. Checks MongoDB connectivity.

```bash
curl http://localhost:8080/health/ready
```

```json
{"status": "ok", "services": {"mongodb": {"status": "ok"}}}
```

Returns `503` (with `"status": "degraded"` and per-service errors under `services`) if a dependency is unreachable.

---

## Service Discovery

### GET /.well-known/decisionbox

Unauthenticated deployment discovery.
A client reads this **before it has any credentials** to learn the API contract version, which capabilities the deployment has, and how to authenticate against it.

Two things about this endpoint are unlike every other one here.
It is mounted ahead of the auth chain, so it answers without a token — and its body is **not** wrapped in the `{"data": ...}` envelope, because a client fetches it before it knows any of the platform's conventions.

```bash
curl http://localhost:8080/.well-known/decisionbox
```

A deployment with authentication off:

```json
{
  "api_version": "v1",
  "features": ["projects", "grounded_chat", "ask_sessions", "ask_session_rename", "me",
               "insights", "recommendations", "lists", "reads", "search", "cross_project_search"],
  "auth": {"type": "none"}
}
```

A deployment with OIDC enabled adds a top-level `oidc` sibling:

```json
{
  "api_version": "v1",
  "features": ["..."],
  "auth": {"type": "oidc"},
  "oidc": {
    "issuer": "https://id.example/realms/decisionbox",
    "mobile_client_id": "decisionbox-mobile",
    "scopes": ["openid", "profile", "email", "roles"],
    "audience": "decisionbox-api"
  }
}
```

A deployment whose API does **not** accept the identity provider's own tokens reports `brokered` and adds a `broker` sibling alongside `oidc`:

```json
{
  "api_version": "v1",
  "features": ["..."],
  "auth": {"type": "brokered"},
  "oidc": {
    "issuer": "https://id.example/",
    "mobile_client_id": "decisionbox-mobile",
    "scopes": ["openid", "profile", "email"],
    "audience": "https://broker.example"
  },
  "broker": {
    "url": "https://broker.example",
    "deployment_id": "6a5e9999169725e95aa71f1d",
    "kind": "decisionbox-cloud"
  }
}
```

In this mode the client signs in at `oidc.issuer` as usual, then exchanges that identity at `broker.url` for a token scoped to this one deployment, and calls the API with **that** token — the access token from the issuer is not accepted.
The distinction matters wherever several deployments share one identity provider: an IdP token says who the holder is and nothing about which deployment they may use, while a brokered token is issued for one deployment by the party that knows the answer.
`broker.kind` names the exchange protocol (`decisionbox-cloud` is the managed-cloud control plane's); a client that does not recognise the value should say so rather than guess at a flow it cannot finish.

`auth.type` is **always explicit** (`none`, `oidc` or `brokered`), so a client never infers "no authentication" from a missing field — a misconfigured OIDC deployment would otherwise be silently downgraded to anonymous access.
`oidc` is present for `oidc` and `brokered` (both begin with a sign-in at the issuer); `mobile_client_id` may be an empty string on a deployment that runs the dashboard client only.
`broker` is present if and only if `auth.type` is `brokered`.

An optional `branding` object is passed through verbatim when a deployment overlay registers one.

Any method other than `GET` returns `405`, not `401` — the endpoint exists to be read without a login, so it never asks for one.
The response is served `Cache-Control: no-store`, so a shared proxy cannot hand one deployment's auth mode to a client pointed at another.

**What is deliberately absent.** The `features` list carries only capabilities the server mounts unconditionally.
Plan- or licence-gated features (executive summaries, reports) are reported after login by `GET /api/v1/capabilities`, which knows the entitlement.
Whether a question runs as an asynchronous Ask turn is not here either: that depends on the project and on the caller's role, so it is not a property of the deployment — a client discovers it per response (a `202` carrying a turn id instead of an answer).

---

## System

### GET /api/v1/system

Component inventory for the running deployment — the services and the in-process workers that ride inside them, each with the version it reports.
The list is built from a registry, not hardcoded, so additional components registered by a build appear automatically.

```bash
curl http://localhost:8080/api/v1/system
```

```json
{
  "data": {
    "components": [
      {"name": "API", "kind": "service", "version": "0.10.0", "commit": "a1b2c3d", "build_date": "2026-06-01T12:00:00Z"},
      {"name": "Agent", "kind": "service", "version": "0.10.0", "note": "agent binary bundled in the API image, run as a subprocess; shares the API image version"},
      {"name": "Schema indexing", "kind": "worker", "version": "0.10.0", "runs_in": "API", "note": "runs in-process inside the API service; shares its image version"},
      {"name": "Validation jobs", "kind": "worker", "version": "0.10.0", "runs_in": "API", "note": "runs in-process inside the API service; shares its image version"}
    ]
  }
}
```

Each component carries:

- `name` — human-facing component name.
- `kind` — `service` (a deployable image) or `worker` (a background loop running inside a parent service).
- `version` — the reported version. For a worker this is its parent image's version. For the Agent it depends on `RUNNER_MODE`: in `kubernetes` mode it is the tag of the configured agent image (`AGENT_IMAGE`); in `subprocess` mode (the default) it is the bundled agent binary's version (the same as the API's), since `AGENT_IMAGE` is not used.
- `commit`, `build_date` — git commit and build timestamp, when stamped at build time (see [Configuration → Build metadata](configuration.md#build-metadata)).
- `runs_in` — for a worker, the parent service it runs inside.
- `note` — clarification, e.g. that a worker shares its parent image's version, or that the Agent runs as a Job rather than a live service.

Only components that are actually running are listed: the Schema indexing worker appears only when vector search (Qdrant) is configured, since it does not start otherwise.

The version values are injected at image build time via `-ldflags`; an un-stamped local build reports the source-tree default (`0.4.0-dev`).
The Dashboard surfaces this inventory on its **System** page, adding its own build version (which the API cannot know, as the dashboard is a separate image).

---

## Scoring

### GET /api/v1/scoring/engines

The confidence engine's calibration, per engine version.

Served rather than duplicated in the dashboard, because a document has to be explained with the cutoffs that actually scored it.
Everything a reader needs about a specific insight or recommendation is stored on the document itself — its band, the reason, the base, each deduction and the final score (see [Scoring](data-models.md#scoring)).
This endpoint supplies only the line the document cannot carry: which cutoff its score crossed.
It also serves the severity-weight contract — `max_weight`, the top of the range a configured weight must fall in, and `global_risk_categories`, the cross-cutting category ids every pack may map an area to — for the same reason: the playbook editor enforces them on input and the pack validator rejects a violation on save, and two copies of a contract are two chances to disagree about it.

```bash
curl http://localhost:8080/api/v1/scoring/engines
```

```json
{
  "data": {
    "current_version": 1,
    "engines": [
      {
        "version": 1,
        "confidence": {
          "bases": {
            "confirmed": 0.95,
            "supported": 0.8,
            "partial": 0.55,
            "unverifiable": 0.2,
            "rejected": 0.05
          },
          "default": 0.25,
          "cutoffs": {"high": 0.75, "medium": 0.4},
          "floor": 0.05,
          "docks": [
            {"code": "degraded_evidence", "label": "A source reported the rows behind this are not a faithful answer to the query", "max": 0.1, "cap": 0.2},
            {"code": "refuted_arithmetic", "label": "A number's own arithmetic does not reproduce it", "max": 0.1, "cap": 0.15, "shared_cap_with": "refuted_quantifier"},
            {"code": "refuted_quantifier", "label": "A claim about rank, count or trend is false over the rows it cites", "max": 0.1, "cap": 0.15, "shared_cap_with": "refuted_arithmetic"},
            {"code": "unresolved_figure", "label": "The text still carries a reference to a number that was never supplied", "max": 0.05},
            {"code": "sample_ended_early", "label": "Checking ran past the end of the retained row sample", "max": 0.05}
          ]
        },
        "severity": {
          "amount_bands": [],
          "share_bands": [{"at": 20, "band": "high"}, {"at": 5, "band": "medium"}],
          "magnitudes": {"high": 1, "medium": 0.6, "low": 0.25},
          "baseline": 0.6,
          "cutoffs": {"high": 0.66, "medium": 0.33},
          "default_weight": 1,
          "max_weight": 3,
          "global_risk_categories": ["compliance", "security", "data_quality"]
        }
      }
    ]
  }
}
```

The example is abridged: each engine also carries a `priority` block with the tier weights and the matrix.

- `current_version` is what this deployment's agent stamps on a document it scores now.
- `engines` lists every calibration this build can explain a document with, ascending by version. A document whose `engine_version` is absent from the list was scored by a newer agent than this API; a reader should render the rest of the breakdown and omit the cutoff line rather than substitute another version's numbers.
- `bases` is keyed by the verdict a document carries. The two verdicts that mean validation never ran (`validation_disabled`, `skipped_budget_cap`) are deliberately absent — they take `default`, and their band is terminal rather than decided by a cutoff.
- `cutoffs` are inclusive: a score at exactly `high` is high.
- A deduction's `cap` bounds the total it may charge; `shared_cap_with` names the other deduction it shares that total with, which is why two 0.1 deductions can only come to 0.15 between them.
- `severity.amount_bands` ships EMPTY, and the empty array is the information rather than an omission: an absolute money cutoff is a property of a business, not of the engine, so an unconfigured deployment bands on the share and still shows the amount at stake.
- `severity.max_weight` is the top of the range a configured severity weight must fall in, `(0, max_weight]`, and `severity.global_risk_categories` are the cross-cutting risk category ids available to every domain pack. See [Risk taxonomy and severity weights](data-models.md#risk-taxonomy-and-severity-weights).

Read-only, and served to any authenticated viewer.
`Cache-Control: no-store`, because a cached copy would explain a document with whichever version was deployed when the response was cached.

---

## Providers

### GET /api/v1/llm/layers

List the LLM layers a project configures a model for. The dashboard reads this
rather than holding a copy of the list, so a layer added server-side appears in
the UI with no front-end release.

```bash
curl http://localhost:8080/api/v1/llm/layers
```

```json
{
  "data": {
    "version": 1,
    "default_layer_key": "default",
    "layers": [
      {
        "key": "exploration",
        "label": "Exploration",
        "description": "The discovery agent's autonomous exploration of the warehouse.",
        "group": "main",
        "refuses_reasoning_models": false
      },
      {
        "key": "table_descriptions",
        "label": "Table descriptions",
        "description": "The searchable description written for each table during schema indexing.",
        "group": "small",
        "refuses_reasoning_models": true
      }
    ]
  }
}
```

`version` is the configuration generation a project must be configured at.
`refuses_reasoning_models` is the layer's pre-flight rule, sent as data so the
model picker can warn before a save the API would reject.

### GET /api/v1/projects/{id}/llm/config

The project's per-layer configuration, as the settings page should render it.

For a project that has never been configured, the values are **seeded** from
its legacy `llm` / `blurb_llm` fields and `seeded` is `true` — which is what
makes the forced trip through settings a review rather than a seventeen-row
data-entry exercise. The seed lives here rather than in the project document
so a client that round-trips `GET /projects/{id}` into a `PUT` cannot silently
configure the project and skip that review.

```bash
curl http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/llm/config
```

```json
{
  "data": {
    "configured": false,
    "version": 0,
    "required_version": 1,
    "revision": 0,
    "seeded": true,
    "seeded_providers": true,
    "seeded_layer_models": true,
    "providers": [{"id": "default", "provider": "bedrock", "config": {"region": "us-east-1"}}],
    "layer_models": {"default": {"provider_id": "default", "model": "us.anthropic.claude-opus-4-8-v1", "config": {"prompt_cache": "true"}}}
  }
}
```

Each half is seeded **independently**, so `seeded_providers` and
`seeded_layer_models` can differ: storing `llm_providers` alone leaves the
rows still pre-filled from the legacy fields for review. `seeded` stays true
while either half is derived.

A derived row is withheld unless the connection it names still matches the one
its model was chosen for — the same provider and the same connection
configuration, not merely the same provider slug, because two Ollama hosts
serve whatever each has installed — and unless that connection is one the
project actually has. Where the connection does match, model-scoped settings
the legacy config still carries (a token cap, a wire override) are carried
into the pre-fill rather than dropped. One provider's model id is
not a sensible suggestion against another's endpoint, a publisher model cannot
be sent to a dedicated endpoint that serves its own, and a row naming an entry
the project does not have would be refused on save with a message about an id
nobody typed. The default row is required, so an incomplete pre-fill is no
pre-fill.

`revision` is the project's `llm_config_revision`. Send it back as
`if_llm_config_revision` on `PUT /api/v1/projects/{id}` to make the write
conditional on the configuration not having moved since.

### GET /api/v1/providers/llm

List registered LLM providers with metadata and config fields.

```bash
curl http://localhost:8080/api/v1/providers/llm
```

```json
{
  "data": [
    {
      "id": "claude",
      "name": "Claude (Anthropic)",
      "description": "Anthropic Claude API - direct access",
      "config_fields": [
        {"key": "model", "label": "Model", "required": true, "type": "string", "default": "claude-sonnet-4-6"}
      ],
      "auth_methods": [
        {
          "id": "api_key",
          "name": "API Key",
          "description": "Anthropic Claude API key.",
          "fields": [
            {"key": "credentials_json", "label": "API Key", "required": true, "type": "credential", "placeholder": "sk-ant-..."}
          ]
        }
      ],
      "models": [
        {"id": "claude-opus-4-7",  "display_name": "Claude Opus 4.7",  "wire": "anthropic", "max_output_tokens": 128000, "pricing": {"input_per_million": 5.0, "output_per_million": 25.0}},
        {"id": "claude-sonnet-4-6","display_name": "Claude Sonnet 4.6","wire": "anthropic", "max_output_tokens":  64000, "pricing": {"input_per_million": 3.0, "output_per_million": 15.0}},
        {"id": "claude-haiku-4-5", "display_name": "Claude Haiku 4.5", "wire": "anthropic", "max_output_tokens":  64000, "pricing": {"input_per_million": 1.0, "output_per_million":  5.0}}
      ],
      "default_max_output_tokens": 16384,
      "supports_tools": true
    }
  ]
}
```

### GET /api/v1/projects/{id}/llm/extended-models

List project-scoped LLM model entries contributed by any registered external model registry (see [Plugin hooks: External model registry](../concepts/plugin-hooks.md#hook-7--external-model-registry)).
Returns an empty array when no external model registry extender is registered.
Each entry has the same shape as a model row inside `GET /api/v1/providers/llm`, so the dashboard's model picker can merge both lists without reshaping.

```bash
curl http://localhost:8080/api/v1/projects/proj-123/llm/extended-models
```

```json
{
  "data": [
    {
      "id": "ext:my-custom-model",
      "display_name": "My Custom Model",
      "wire": "openai-compat",
      "max_output_tokens": 4096,
      "max_input_tokens": 32000,
      "input_price_per_million": 1.5,
      "output_price_per_million": 7.5
    }
  ]
}
```

### GET /api/v1/providers/warehouse

List registered warehouse providers with metadata and config fields.

```bash
curl http://localhost:8080/api/v1/providers/warehouse
```

```json
{
  "data": [
    {
      "id": "bigquery",
      "name": "Google BigQuery",
      "description": "Google Cloud BigQuery data warehouse",
      "dialect": "BigQuery Standard SQL",
      "config_fields": [
        {"key": "project_id", "label": "GCP Project ID", "required": true, "type": "string"},
        {"key": "location", "label": "Location", "type": "string", "default": "US"},
        {"key": "dataset", "label": "Default Dataset", "type": "string"}
      ]
    }
  ]
}
```

---

## Domains

### GET /api/v1/domains

List available domains with their categories.

```bash
curl http://localhost:8080/api/v1/domains
```

```json
{
  "data": [
    {
      "id": "gaming",
      "categories": [
        {"id": "match3", "name": "Match-3", "description": "Puzzle games with match-3 mechanics (e.g., Candy Crush, Homescapes)"},
        {"id": "idle", "name": "Idle / Incremental", "description": "Games focused on resource accumulation, prestige cycles, and offline progression"},
        {"id": "casual", "name": "Casual / Hyper-Casual", "description": "Simple, accessible games with short sessions and broad appeal, often ad-monetized"}
      ]
    },
    {
      "id": "social",
      "categories": [
        {"id": "content_sharing", "name": "Content Sharing", "description": "Platforms focused on creating and sharing content — photos, videos, stories"}
      ]
    }
  ]
}
```

### GET /api/v1/domains/{domain}/categories/{category}/schema

Get profile JSON Schema for a domain/category. Used by the dashboard to render dynamic forms.

```bash
curl http://localhost:8080/api/v1/domains/gaming/categories/match3/schema
```

Returns a JSON Schema object defining the profile fields (basic_info, gameplay, monetization, boosters, etc.).

### GET /api/v1/domains/{domain}/categories/{category}/areas

Get the analysis areas a **domain pack** declares for a category.

These seed a project's own areas once, at project creation, and the two diverge from then on — a project adds custom areas, switches areas off and deletes custom ones.
So this endpoint answers "what would a project in this category start with", which is what a flow that picks a category *before* the project exists needs.
For a project that already exists, read its own areas from [`GET /projects/{id}/prompts`](#get-apiv1projectsidprompts); those, and not these, are what a discovery run can be asked for.

```bash
curl http://localhost:8080/api/v1/domains/gaming/categories/match3/areas
```

```json
{
  "data": [
    {"id": "churn", "name": "Churn Risks", "description": "Players at risk of leaving the game", "keywords": ["churn", "retention", "cohort"], "is_base": true, "priority": 1},
    {"id": "engagement", "name": "Engagement Patterns", "is_base": true, "priority": 2},
    {"id": "monetization", "name": "Monetization Opportunities", "is_base": true, "priority": 3},
    {"id": "levels", "name": "Level Difficulty", "is_base": false, "priority": 4},
    {"id": "boosters", "name": "Booster Usage", "is_base": false, "priority": 5}
  ]
}
```

---

## Projects

### POST /api/v1/projects

Create a new project.

```bash
curl -X POST http://localhost:8080/api/v1/projects \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Puzzle Quest Analytics",
    "description": "Match-3 puzzle game analytics",
    "domain": "gaming",
    "category": "match3",
    "warehouse": {
      "provider": "bigquery",
      "project_id": "my-gcp-project",
      "datasets": ["analytics_data", "features"],
      "location": "US",
      "filter_field": "app_id",
      "filter_value": "my-app-123"
    },
    "llm": {
      "provider": "claude",
      "model": "claude-sonnet-4-6",
      "config": {}
    }
  }'
```

```json
{
  "data": {
    "id": "507f1f77bcf86cd799439011",
    "name": "Puzzle Quest Analytics",
    "domain": "gaming",
    "category": "match3",
    "status": "active",
    "warehouse": { "provider": "bigquery", "datasets": ["analytics_data"], "location": "US", "config": { /* ... */ } },
    "llm":       { "provider": "claude",  "model": "claude-sonnet-4-6" }
  }
}
```

The full saved project is echoed back in `data`. Domain pack prompts are automatically seeded into the project on creation.

### GET /api/v1/projects

List all projects.

```bash
curl http://localhost:8080/api/v1/projects
```

```json
{
  "data": [
    {
      "id": "507f1f77bcf86cd799439011",
      "name": "Puzzle Quest Analytics",
      "domain": "gaming",
      "category": "match3",
      "status": "active",
      "last_run_status": "completed",
      "last_run_at": "2026-03-14T10:30:00Z",
      "last_run_completed_at": "2026-03-14T10:42:00Z"
    }
  ]
}
```

Each project carries a summary of its most recent discovery run, derived
from the latest `discovery_runs` record at read time:

- `last_run_status` — the run's lifecycle status: `pending`, `running`,
  `completed`, `failed`, or `cancelled`. Omitted when the project has
  never started a run.
- `last_run_at` — when the most recent run started (RFC 3339). Clients
  count elapsed time up from this while a run is in progress.
- `last_run_completed_at` — when it finished (RFC 3339). Omitted while
  the run is still in progress or never completed.

### GET /api/v1/projects/{id}

Get a project with full configuration.

```bash
curl http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011
```

Returns the complete project object including warehouse, LLM, and profile configuration, plus the same `last_run_status` / `last_run_at` / `last_run_completed_at` run summary as the list endpoint.

### PUT /api/v1/projects/{id}

Update a project. Supports partial updates — only fields present in the request body are updated. Prompts and profile are preserved if not included.

```bash
curl -X PUT http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011 \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Puzzle Quest (Updated)"
  }'
```

#### The per-layer LLM configuration

`llm_providers` and `layer_models` are applied independently: a body naming
one leaves the other exactly as stored. Two guards apply to a body that names
only `llm_providers`.

A write that **repoints** a connection — a different `provider`, or a
different `endpoint_id` — is refused with a `400` while stored `layer_models`
rows still name that entry, naming the layers to re-choose. Those rows' models
were chosen for the endpoint being replaced, and the project would otherwise
stay runnable asking the new one for them. Send `layer_models` in the same
request with those models re-chosen. A write that only adds an entry, or
changes a region, a base URL or a TLS setting, is unaffected.

A write that stores connections on a project with **no** rows is accepted and
leaves `llm_config_version` at `0`: discovery is still refused and the
dashboard still sends the user to settings.

#### Conditional writes

`if_llm_config_revision` makes a write conditional on the project still being
at that `llm_config_revision`. A stale value is refused with a `409` telling
the user to reload; a value that is not a number, or sent more than once in
any spelling, is a `400`.

**A write that touches the configuration can get a `409` without sending a
pin.** Omitting the field no longer means "unconditional": such a write is
held to the revision the server read for that request, so it cannot land on a
configuration it never saw and revert it. The two cases differ in what they
mean. Sending a pin and being refused says *your page was already out of date
when you started* — reload and re-apply. Being refused without one says
*something landed while this request was in flight* — read, re-apply and send
it again, which is what a retry loop should do. A request that names no part
of the configuration is never refused this way, because it no longer writes
one.

On a **managed deployment** that carve-out does not apply: every update
applies the gateway preset whether or not the request mentioned the
configuration, so a plain rename is a configuration write and can be refused
without a pin like any other. Such a deployment's clients should re-read and
reapply on a `409` even for requests that name no LLM field.

It is honoured on **any** request that sends it, not only one naming an LLM
field. This endpoint reads the project, merges the request onto it and writes
the whole document back, so an unrelated edit made from a stale read writes
its stale copy of the LLM fields too — a pin on such a request is a
meaningful assertion. The expectation is also carried into the database write
itself, so two saves cannot both pass the check and have the second silently
replace the first.

The revision moves when the configuration a client is **shown** changes, which
for a project with no stored rows includes the legacy `llm` / `blurb_llm`
fields and the `prompt_cache_enabled` / `reasoning_enabled` toggles the
settings pre-fill is derived from. A save that changes nothing moves nothing.

It **advances inside the write**, never from a value the request computed.
Two requests that read one revision and compute different configurations
would both propose the next, and whichever landed second would publish its
configuration under a revision an editor already holds — so a stale save
would pass. An atomic increment gives two changing writes two revisions.

**A write carries only the fields the request changed** — every field, not
just the LLM ones. This endpoint reads the project, merges the request onto it
and hands the whole document to the write, so without that scoping a rename
made from a stale read replays its own copy of everything it did not touch and
silently reverts whatever landed in between. The write compares against the
project as the request read it: a field it did not touch is not written, and
one it changed or derived is. Two editors changing different fields therefore
keep each other's changes, and the response reports what the database holds
rather than what the request computed.

An explicit `null` precondition is a `400`, not an omission: a client that
serialises a missing revision as `null` is asking for a conditional write and
would otherwise silently get an unconditional one.

```bash
curl -X PUT http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011 \
  -H "Content-Type: application/json" \
  -d '{
    "if_llm_config_revision": 7,
    "llm_providers": [{"id": "default", "provider": "bedrock", "config": {"region": "us-east-1"}}],
    "layer_models": {"default": {"provider_id": "default", "model": "us.anthropic.claude-haiku-4-5-20251001-v1:0"}}
  }'
```

`llm_config_revision` itself is server-owned: a value in a request body is
ignored on `PUT` **and** on `POST`, so neither round-tripping a project
through an update nor cloning one from its `GET` response can assert a
revision. It is always present in a response, including as `0`, because
"still zero" and "not told" are different answers and a client that has to
guess between them gets a conflict it did not earn.

### DELETE /api/v1/projects/{id}

Delete a project and all its data (discoveries, feedback, secrets, prompts).

```bash
curl -X DELETE http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011
```

---

## Schema index

### GET /api/v1/projects/{id}/schema-index/runs

Return the durable per-datasource schema-index run history, newest `finished_at` first.
Each record is stamped when a datasource finishes indexing (success or failure) and survives the next run — unlike the live, project-level `schema-index/status`.

Query parameters (both optional):

- `datasource_id` — filter to one data source; omit to list every data source's runs.
- `limit` — cap the number of records (default 50, max 200).

```bash
curl "http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/schema-index/runs?datasource_id=wh_redshift&limit=20"
```

```json
{
  "data": {
    "runs": [
      {
        "datasource_id": "wh_redshift",
        "datasource_name": "Redshift — Sales",
        "run_id": "20260911T142000.000Z",
        "kind": "tables",
        "objects_indexed": 42,
        "blurbs_generated": 42,
        "status": "ready",
        "phase_durations": { "schema_discovery": 3200, "describing_tables": 12800, "embedding": 540 },
        "tokens_in": 10240,
        "tokens_out": 5120,
        "started_at": "2026-09-11T14:19:40Z",
        "finished_at": "2026-09-11T14:20:00Z"
      }
    ]
  }
}
```

A `failed` run carries the same shape with `"status": "failed"` and an `"error"` string.

### GET /api/v1/projects/{id}/schema-cache/tables

List a data source's qualified table names, one entry per table.
The exact form is provider-dependent — `<dataset>.<table>` for BigQuery, `<schema>.<table>` for Postgres / Snowflake / Databricks, `dbo.orders` for MSSQL.
Requires `viewer`.

Query parameters (both optional):

- `warehouse_id` — the data source to list (empty resolves to the primary). An id that is not on the project answers `404`.
- `source` — which catalogue to answer from:
  - `index` (the default) — the names the agent has indexed for that data source, falling back to a live names-only enumeration of the warehouse while that cache is empty (i.e. before the first index). An unwired cache repository, or a failed live enumeration, answers with an empty list.
  - `warehouse` — always the live enumeration, so the response is the warehouse's catalogue regardless of what is **indexed**. A caller choosing which tables to index needs this: a registered [`ListTables` filter](../concepts/plugin-hooks.md) narrows the set that gets indexed, which makes the index a subset of the warehouse, and an index-sourced list could then only ever offer the tables already indexed. This option bypasses the index, **not** deployment-level filtering — a registered `ListTables` filter runs on the live listing too, so a plugin that filters both paths returns its restricted set either way. A failed enumeration answers `503` rather than falling back to the indexed names. Its body is deliberately generic, and the handler logs no driver text either: it can quote the connection string it failed to parse, password included, and this route is open to a `viewer`. `POST /test/warehouse` returns the agent's message to an `admin`, the tier raw warehouse diagnostics belong to. The API logs a failure *class* alongside the project and data source — `refused_by_warehouse_or_filter`, `agent_failed_to_run`, `agent_returned_no_result` — which is the distinction an operator acts on and is safe to write to a log sink; in the default subprocess runner mode the runner buffers the agent's stderr without writing it anywhere, so this is the only trace the failure leaves. (Note that in the docker and kubernetes runner modes the runner relays the agent's container output to the API's log, so a driver message can still land there by that route — [#588](https://github.com/decisionbox-io/decisionbox-platform/issues/588).) The failure is not necessarily the connection: a registered `ListTables` filter failing for every dataset answers the same `503`, and a connection test would pass.

  Any other value answers `400`, as does repeating the parameter — two well-formed values naming different catalogues is a request to resolve, not to guess at.

The live enumeration lists names only — no schema pull, no table descriptions, no embeddings — and runs the agent's `--list-tables` mode against the warehouse under `LIST_TABLES_TIMEOUT_SECONDS` (see [Configuration](configuration.md)).
Results are cached per data-source configuration for a short TTL and concurrent callers share one run, so repeated polls do not each spawn an agent.
A deployment with no agent runner has no live enumeration: `source=warehouse` answers `503` there.

```bash
curl "http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/schema-cache/tables?source=warehouse"
```

```json
{
  "data": {
    "tables": ["public.customers", "public.orders", "public.payments"]
  }
}
```

An empty result is `[]`, never `null`.

A `source=warehouse` enumeration **skips a dataset it cannot read** and still
succeeds on the strength of the others — blanking a usable picker over one
unreadable schema would be worse. Those datasets are named, so a partial
catalogue is never served as a complete one:

```json
{
  "data": {
    "tables": ["public.customers", "public.orders"],
    "unlisted_datasets": ["staging"]
  }
}
```

`unlisted_datasets` is **omitted** when every dataset listed, so its presence
means the catalogue is incomplete. The converse needs an agent that sends the
field: an agent image older than the API never emits it, so on a deployment
mid-upgrade an absent field means "this agent doesn't say" rather than "nothing
was skipped". The API takes that at face value, because treating it as unknown
would flag every normal listing from such a deployment. It is never sent for `source=index`, which
answers from the cache and enumerates nothing. Only an all-datasets failure is a
`503`.

The granularity is the dataset. A provider may also drop an individual table
whose metadata it cannot fetch and still return the rest without an error
([#587](https://github.com/decisionbox-io/decisionbox-platform/issues/587)), so
an absent `unlisted_datasets` means every dataset answered — not that every
table in the warehouse is in the response.

---

## Schema editor

Advanced, hand-editing of the indexed schema. Reads require `viewer`; edits and
deletions require `member`. **Manual edits are ephemeral** — a re-index
re-discovers the schema from the warehouse and discards them (Clear schema cache
discards them too, re-discovering on the next re-index) — but every edit is
recorded in a durable audit trail, and `since_last_index` powers the "N manual
edits will be lost" warning shown before a re-index / cache clear.

### GET /api/v1/projects/{id}/schema-editor/tables

List a datasource's indexed tables — structure (columns) from the Mongo schema
cache joined with the blurb + keywords from Qdrant. Sample data is omitted.

Query parameters (all optional):

- `datasource_id` — the data source to browse (empty resolves to the primary).
- `search` — case-insensitive substring filter on the table name.
- `limit` — cap the number of tables returned (default 200, max 1000). `truncated`
  is `true` when more matched than were returned.

```bash
curl "http://localhost:8080/api/v1/projects/507f.../schema-editor/tables?datasource_id=wh_redshift&search=orders"
```

```json
{
  "data": {
    "tables": [
      {
        "table": "public.orders",
        "row_count": 128394,
        "columns": [{ "name": "id", "type": "int", "nullable": false, "category": "primary_key" }],
        "blurb": "One row per customer order.",
        "keywords": ["orders", "revenue"],
        "has_blurb": true,
        "embedding_model": "openai/text-embedding-3-large"
      }
    ],
    "total": 1,
    "truncated": false,
    "datasource_id": "wh_redshift"
  }
}
```

### PUT /api/v1/projects/{id}/schema-editor/tables?datasource_id=&table=

Apply an edit to one table. `table` is the qualified name (query param). The body
carries only the fields being changed; `columns` is the set to **keep** (removal
only — the server intersects it by name with the existing columns). A blurb change
re-embeds and replaces the Qdrant point; keyword/column changes are payload-only.

```bash
curl -X PUT "http://localhost:8080/api/v1/projects/507f.../schema-editor/tables?table=public.orders" \
  -H 'Content-Type: application/json' \
  -d '{"blurb":"One row per customer order.","columns":[{"name":"id"},{"name":"total"}]}'
```

Returns the updated table view (same shape as a list entry). `412` when a blurb
edit is requested but the project has no embedding provider configured.

### DELETE /api/v1/projects/{id}/schema-editor/tables?datasource_id=&table=

Remove a table from the index — its Qdrant blurb point and its Mongo cache row.

```bash
curl -X DELETE "http://localhost:8080/api/v1/projects/507f.../schema-editor/tables?table=public.orders"
```

### GET /api/v1/projects/{id}/schema-editor/edits

The manual-edit audit trail (newest first) plus an "edits at risk" counter,
`since_last_index`: the number of manual edits — of every kind (blurb, keywords,
column removal, table delete) — made since the latest indexing run. That is what
a re-index *or* a Clear schema cache will discard, because both re-discover the
schema from the warehouse. The counter (and the `edits` list) is scoped to
`datasource_id` when it is supplied, else project-wide.

```bash
curl "http://localhost:8080/api/v1/projects/507f.../schema-editor/edits?datasource_id=wh_redshift"
```

```json
{
  "data": {
    "edits": [
      {
        "project_id": "507f...",
        "datasource_id": "wh_redshift",
        "table": "public.orders",
        "action": "blurb_edit",
        "before": "Orders.",
        "after": "One row per customer order.",
        "actor": "analyst@example.com",
        "at": "2026-09-17T14:20:00Z"
      }
    ],
    "since_last_index": 1
  }
}
```

---

## Prompts

### GET /api/v1/projects/{id}/prompts

Get the project's editable prompts. These are copies of the domain pack defaults, customizable per-project.

`analysis_areas` is the project's own set of areas, and it is what a discovery run executes: the agent builds its list from here and skips every entry with `enabled: false`.
The dashboard's **Run discovery → Select areas** picker and the `areas` field of [`POST /projects/{id}/discover`](#post-apiv1projectsiddiscover) both read these ids, so a custom area added here is runnable and a disabled one is not.

```bash
curl http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/prompts
```

```json
{
  "data": {
    "exploration": "# Gaming Analytics Discovery Agent\n\nYou are an autonomous...",
    "recommendations": "# Generate Actionable Recommendations\n\n...",
    "base_context": "## Project Profile\n\n{{PROFILE}}\n\n...",
    "risk_taxonomy": [
      { "id": "player_churn", "label": "Player churn", "weight": 2.5 },
      { "id": "monetization", "label": "Monetization", "weight": 2.0 }
    ],
    "analysis_areas": {
      "churn": {
        "name": "Churn Risks",
        "description": "Players at risk of leaving the game",
        "keywords": ["churn", "retention"],
        "prompt": "# Churn Pattern Analysis\n\n...",
        "is_base": true,
        "enabled": true,
        "priority": 1,
        "risk_categories": ["player_churn"]
      }
    }
  }
}
```

`risk_taxonomy` and each area's `risk_categories` / `severity_weight` are the severity weighting: they decide what a finding in the area is multiplied by, and the business-risk flags it carries.
Both are snapshotted from the domain pack when the project is created and are editable here afterwards.
A stated weight must be in `(0, 3]`; a category id must be one the taxonomy declares or one of the engine's cross-cutting ids, which [`GET /api/v1/scoring/engines`](#get-apiv1scoringengines) serves alongside the ceiling.
See [Risk taxonomy and severity weights](data-models.md#risk-taxonomy-and-severity-weights).

### PUT /api/v1/projects/{id}/prompts

Update prompts. Any field can be updated independently.

```bash
curl -X PUT http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/prompts \
  -H "Content-Type: application/json" \
  -d '{
    "base_context": "## Updated Project Profile\n\n{{PROFILE}}\n\n...",
    "analysis_areas": {
      "churn": {
        "name": "Churn Risks",
        "prompt": "# Updated Churn Analysis\n\n...",
        "enabled": true
      }
    }
  }'
```

---

## Discoveries

### POST /api/v1/projects/{id}/discover

Trigger a discovery run. Spawns the agent as a subprocess or K8s Job.

Request body (all fields optional):

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `areas` | `string[]` | *(all)* | Selective discovery — run only these analysis areas. Empty/omitted = every **enabled** area. The ids are the project's own (`GET /projects/{id}/prompts` → `analysis_areas`), so a custom area is as runnable as a pack one; an area with `enabled: false` is not. |
| `max_steps` | `int` | `100` | Maximum exploration steps. |
| `min_steps` | `int` | `floor(0.6 * max_steps)` | Floor on exploration steps before the agent will accept a `done` signal from the LLM. `0` disables the floor. Recommended for reasoning models (Qwen3, DeepSeek-R1, GPT-OSS) that tend to terminate exploration too early. Must be in `[0, max_steps]` — values outside that range return `400`. |

Returns `409` when the project's LLM models have not been configured, with a
message naming its settings page. This is the shared trigger seam, so the run
button, this endpoint and scheduled runs all hit the same check — a schedule on
an unconfigured project fails until someone visits settings, and records that
reason in its run history. Managed deployments are never gated.

```bash
# Run all areas with default steps and the 60%-of-max_steps floor
curl -X POST http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/discover

# Run specific areas with custom step count
curl -X POST http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/discover \
  -H "Content-Type: application/json" \
  -d '{"areas": ["churn", "monetization"], "max_steps": 50}'

# Force a stricter floor for a reasoning model (e.g., Qwen3 on Bedrock)
curl -X POST http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/discover \
  -H "Content-Type: application/json" \
  -d '{"max_steps": 100, "min_steps": 80}'

# Disable the floor entirely
curl -X POST http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/discover \
  -H "Content-Type: application/json" \
  -d '{"max_steps": 100, "min_steps": 0}'
```

```json
{
  "status": "started",
  "run_id": "507f1f77bcf86cd799439012",
  "message": "Discovery agent started"
}
```

Returns `409 Conflict` if a discovery is already running for this project.
Returns `400 Bad Request` if `min_steps` is negative or exceeds `max_steps`.

Returns `400 Bad Request` when `areas` is given and **none** of its ids is an enabled analysis area on the project, naming the ids the project can run.
Such a run would analyse nothing — the agent drops disabled areas before it matches the requested ids — and then report `completed`, which reads as a result rather than a rejected request.
A request that names one enabled area and one disabled one still runs; the agent works through the areas it resolved.

### GET /api/v1/projects/{id}/discoveries

List all discoveries for a project (newest first). Excludes heavy log fields for performance.

```bash
curl http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/discoveries
```

```json
{
  "data": [
    {
      "id": "507f1f77bcf86cd799439013",
      "project_id": "507f1f77bcf86cd799439011",
      "run_type": "full",
      "discovery_date": "2026-03-14T10:30:00Z",
      "total_steps": 42,
      "duration": 480000000000,
      "insights": [...],
      "recommendations": [...],
      "summary": {"total_insights": 7, "total_recommendations": 5, "queries_executed": 42}
    }
  ]
}
```

### GET /api/v1/discoveries/{id}

Get a single discovery with full data (including exploration log, analysis log, validation log).

```bash
curl http://localhost:8080/api/v1/discoveries/507f1f77bcf86cd799439013
```

Returns the complete `DiscoveryResult` including all logs.

### GET /api/v1/projects/{id}/discoveries/latest

Get the most recent discovery for a project.

### GET /api/v1/projects/{id}/discoveries/{date}

Get a discovery by date (format: `YYYY-MM-DD`).

### GET /api/v1/projects/{id}/status

Get the current discovery status for a project (running, completed, or null).

```bash
curl http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/status
```

```json
{
  "data": {
    "run": {
      "id": "507f1f77bcf86cd799439012",
      "status": "running",
      "phase": "exploration",
      "progress": 45,
      "total_queries": 22,
      "insights_found": 3,
      "steps": [...]
    }
  }
}
```

---

## Runs

### GET /api/v1/runs/{runId}

Get live discovery run status with step-by-step progress.

```bash
curl http://localhost:8080/api/v1/runs/507f1f77bcf86cd799439012
```

```json
{
  "data": {
    "id": "507f1f77bcf86cd799439012",
    "project_id": "507f1f77bcf86cd799439011",
    "status": "running",
    "phase": "exploration",
    "phase_detail": "Step 22/100",
    "progress": 45,
    "started_at": "2026-03-14T10:30:00Z",
    "updated_at": "2026-03-14T10:35:00Z",
    "steps": [
      {
        "phase": "exploration",
        "step_num": 1,
        "timestamp": "2026-03-14T10:30:05Z",
        "type": "query",
        "message": "Checking retention rates...",
        "llm_thinking": "Let me start by looking at retention cohorts...",
        "query": "SELECT cohort_date, day_1_retention FROM ...",
        "row_count": 30,
        "query_time_ms": 450
      }
    ],
    "total_queries": 22,
    "successful_queries": 21,
    "failed_queries": 1,
    "insights_found": 3,
    "attempt": 2,
    "last_checkpoint_step": 42,
    "active_ms": 185000,
    "last_resumed_at": "2026-03-14T10:34:00Z",
    "max_steps": 100,
    "min_steps": 60,
    "lifecycle": [
      {"status": "pending", "at": "2026-03-14T09:10:00Z", "reason": "manual", "attempt": 1},
      {"status": "failed", "at": "2026-03-14T10:02:00Z", "reason": "agent exited: signal: killed", "attempt": 1,
       "llm_provider": "claude", "llm_model": "claude-sonnet-5-5"},
      {"status": "running", "at": "2026-03-14T10:34:00Z", "reason": "resumed from the last exploration checkpoint", "attempt": 2}
    ]
  }
}
```

The resume-related fields are all optional and absent on runs that predate checkpointing:

| Field | Meaning |
|-------|---------|
| `attempt` | How many times the run has been started. 1 on create, incremented by each resume. |
| `last_checkpoint_step` | Highest exploration step with a checkpoint. `> 0` on a `failed` run is what makes it resumable; zeroed on success. |
| `active_ms` | Cumulative **active** compute across attempts, so elapsed time excludes the hours a failed run sat waiting to be noticed. Best-effort: an attempt killed before its terminal write contributes nothing. |
| `last_resumed_at` | When the latest attempt was requested. |
| `last_paused_at` | When the run last entered `paused`. Kept across a later resume. |
| `pause_requested_at` | Set while a pause is DRAINING: the operator has asked and the agent stops at its next checkpointed seam. The status stays `running` through that window. |
| `pause_deadline_at` | When an unhonoured pause request lapses. Absent when the deployment disabled the deadline. |
| `max_steps`, `min_steps`, `areas`, `effort` | The run's own parameters, so a resume replays the budget the caller chose. |
| `lifecycle` | Append-only transition log. Each attempt's terminal event carries the LLM provider and model that served it. |

### POST /api/v1/runs/{runId}/resume

Resume a **failed** discovery run from its last exploration checkpoint, re-entering the same run id. The agent replays the steps already executed — no warehouse re-queries and no exploration LLM calls for them — and continues from the next one. A run that died after exploration finished goes straight to analysis, and restores the analysis areas it had already completed rather than re-running them; an area whose analysis had failed is retried.

Requires the `member` role, matching `POST /api/v1/projects/{id}/discover`.

```bash
curl -X POST http://localhost:8080/api/v1/runs/507f1f77bcf86cd799439012/resume
```

```json
{"data": {"status": "resumed", "run_id": "507f1f77bcf86cd799439012", "attempt": 2}}
```

Refusals — all of these are real answers, not errors to retry blindly:

| Status | When |
|--------|------|
| `404` | No such run, or the project it belongs to is gone. |
| `409` | The run is neither `failed` nor `paused`. Those two are the resumable statuses — `cancelled` is a deliberate hard kill and stays terminal, `completed` has nothing left, and `running` / `pending` already have an agent. The message names the run's actual status. |
| `409` | No checkpoint to resume from: it expired (see `DISCOVERY_CHECKPOINT_RETENTION`) or the run died before its first step. Start a new run. |
| `409` | The project fails a precondition a fresh run would also fail — its schema index is not ready, or a plugin owns its lifecycle state. A resume re-enters exploration, so it needs the same guarantees. |
| `409` | Another discovery run is already in progress for the project. |
| `409` | The run stopped being resumable between the check and the flip — another request got there first. |
| `500` | The agent could not be spawned. The run is left `failed` with its checkpoints intact, so it is resumable again. |

Resume does not meter, charge, refund, or open a plan reservation: the run's charge is keyed on its run id and a resume re-enters that id, so it is free by construction.

### POST /api/v1/runs/{runId}/pause

Ask a running discovery to stop **cooperatively**, so it can be resumed later.

The counterpart to cancel, not a variant of it. Cancel kills the agent and deletes the run's checkpoints; pause lets the run finish whatever it is working on, keep that work's checkpoint, and exit into `paused` — which `POST .../resume` accepts. It stops wherever a crash would have left a resumable run: every durable checkpoint write is a seam, so the wait is one step, one insight verdict or one recommendation verdict rather than a phase boundary.

```bash
curl -X POST http://localhost:8080/api/v1/runs/507f1f77bcf86cd799439012/pause
```

```json
{
  "data": {
    "status": "pause_requested",
    "run_id": "507f1f77bcf86cd799439012",
    "attempt": 1,
    "pause_deadline_at": "2026-03-14T11:04:00Z"
  }
}
```

`202` means the request was **recorded**, not that the run has stopped. The agent reads it at its next seam where a checkpoint has just landed, which can be minutes away while an LLM call or a warehouse query finishes — so the run stays `running`, with `pause_requested_at` set, until then. Poll `GET /api/v1/runs/{runId}` for the flip to `paused`.

| Status | When |
|--------|------|
| `403` | The caller has no access to the run's project. |
| `404` | No such run, or the project it belongs to is gone. |
| `409` | The run is not active. The message names its actual status. |
| `409` | The run is past the point where it can be paused — the message names the phase. Accepted for `init`, `schema_discovery`, `exploration`, `analysis` and `recommendations`; refused for the persistence tail (`saving`, `embed_index`), which checkpoints nothing and owes durability for work already done, so a run that has to stop there has to be cancelled instead. |
| `409` | A pause is already pending that has not lapsed, or the run changed while the request was in flight. |

`pause_deadline_at` is when an unhonoured request lapses — `DISCOVERY_PAUSE_DRAIN_TIMEOUT` past the request, 30 minutes by default. Past it the agent ignores the request and a fresh one can be made. It is absent when the deployment set that to `0`.

Pause neither meters nor charges, and closes no plan reservation: the run is not over, so a paused run keeps holding its concurrent-run slot.

See [Pausing a run](../concepts/discovery-lifecycle.md#pausing-a-run) for where a pause takes effect and why.

### DELETE /api/v1/runs/{runId}

Cancel a discovery run. Kills the agent process and updates the run status. Accepts a `running`, `pending` or `paused` run — cancel is the verb that ends a paused one, since `POST .../discard` refuses it.

Cancellation is terminal: the run's exploration checkpoints are deleted and it cannot be resumed. Use `POST .../pause` instead to stop a run and keep its progress.

```bash
curl -X DELETE http://localhost:8080/api/v1/runs/507f1f77bcf86cd799439012
```

```json
{"status": "cancelled"}
```

---

## Insights & Recommendations

The denormalised, per-document views of what discovery produced, across every run of a project.
Each document carries the same id as its copy inside the discovery result, so a link from one reaches the other.

**Marked duplicates are excluded by default.** Phase 9 compares each new insight and recommendation against earlier runs' documents and against the run's own others, and stamps `duplicate_of` plus `similarity_score` on the later one when they are the same thing said twice.
Those documents are real content and are still indexed for search; they are simply not listed or counted alongside the row they restate.
Pass `include_duplicates=1` to see them, with the score that hid them — a suppression made on a similarity score is a judgement that can be wrong, and the rows stay auditable rather than disappearing.
The floor is `DISCOVERY_DOCUMENT_DEDUP_MINSCORE`.

### GET /api/v1/projects/{id}/insights

List a project's insights, newest first.

| Parameter | Default | Meaning |
|-----------|---------|---------|
| `limit` | `50` | Page size. A negative value is `400`. |
| `offset` | `0` | Rows to skip. A negative value is `400`. |
| `include_duplicates` | `false` | `1` or `true` also returns documents marked as duplicates. Any other value, including an absent one, is read as false — the parameter widens a response rather than changing what it means, so a value nobody meant is not worth a `400`. |

```bash
curl "http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/insights?limit=20&include_duplicates=1"
```

```json
{
  "data": [
    {
      "id": "9f1c0a52-6c2e-4a1f-9a17-2b7e5d3c8a04",
      "project_id": "507f1f77bcf86cd799439011",
      "discovery_id": "507f1f77bcf86cd799439013",
      "analysis_area": "inventory",
      "name": "Dead stock concentrated in two sellers",
      "severity": "high",
      "affected_count": 42,
      "duplicate_of": "3a7b1e90-55cd-4f20-8e11-c6d9440a1b77",
      "similarity_score": 0.93
    }
  ]
}
```

### GET /api/v1/projects/{id}/insights/{insightId}

Get one insight. Returns `404` when it belongs to another project — and serves a marked duplicate normally, since asking for a document by id is already explicit.

### GET /api/v1/projects/{id}/recommendations

List a project's recommendations, newest first. Same three parameters as the insight listing, with the same defaults.

### GET /api/v1/projects/{id}/recommendations/{recId}

Get one recommendation. Same rules as a single insight.

## Feedback

A rating belongs to its author. Every record is keyed by
`(discovery_id, target_type, target_id, user_id)`, so one reader's thumb never
replaces another's, and the endpoints report a finding as **the caller's own
rating plus the totals** rather than as rows.

### POST /api/v1/discoveries/{runId}/feedback

Record the caller's rating of an insight, recommendation, or exploration step.
Requires `viewer` — a rating is the reader's own opinion, not project
configuration.

```bash
curl -X POST http://localhost:8080/api/v1/discoveries/507f1f77bcf86cd799439013/feedback \
  -H "Content-Type: application/json" \
  -d '{
    "target_type": "insight",
    "target_id": "churn-1",
    "rating": "like"
  }'
```

```bash
# Dislike with comment
curl -X POST http://localhost:8080/api/v1/discoveries/507f1f77bcf86cd799439013/feedback \
  -H "Content-Type: application/json" \
  -d '{
    "target_type": "insight",
    "target_id": "churn-2",
    "rating": "dislike",
    "comment": "This metric definition is wrong for our game"
  }'
```

| Field | Required | Values | Description |
|-------|----------|--------|-------------|
| `target_type` | Yes | `insight`, `recommendation`, `exploration_step` | What is being rated |
| `target_id` | Yes | string | ID of the target (insight ID, recommendation ID, step number) |
| `rating` | Yes | `like`, `dislike` | The rating |
| `comment` | No | string | Optional comment (typically with dislikes), up to 2000 characters |

`target_id` is limited to 200 characters — it is part of the stored key — and a
longer `target_id` or `comment` is a `400`. Both limits are counted in
Unicode characters, not bytes or UTF-16 units. The dashboard caps the comment
field at the same bound, counted the same way, so a reader cannot write one the
API will refuse and an emoji costs one character on both sides.

Upserted per reader: submitting again replaces **your own** previous rating of
that target and nobody else's.

Writes are authorised against the project the run belongs to, resolved from the
stored discovery rather than from the request body: a reader a project excludes
through `allowed_roles` gets a `403`, because a rating steers what the next
discovery run investigates and avoids.

The response is the finding as it now stands, so a client can update both what
it says about you and what it says about everyone from one call:

```json
{
  "data": {
    "discovery_id": "507f1f77bcf86cd799439013",
    "target_type": "insight",
    "target_id": "churn-1",
    "mine": {
      "id": "507f1f77bcf86cd799439014",
      "user_id": "auth0|abc123",
      "rating": "like",
      "created_at": "2026-12-01T10:30:00Z"
    },
    "likes": 8,
    "dislikes": 1
  }
}
```

### GET /api/v1/discoveries/{runId}/feedback

List one entry per **rated** target of a discovery run, in `(target_type,
target_id)` order. A target nobody has rated is absent rather than reported as
empty. Requires `viewer`.

```bash
curl http://localhost:8080/api/v1/discoveries/507f1f77bcf86cd799439013/feedback
```

Each entry has the shape shown above. `mine` is `null` — present and null,
never absent — when the caller has not rated that target, so a client can tell
"no rating of mine" from "a field I do not recognise"; `likes` and `dislikes`
count every reader.

No other reader's row is returned, so a reader's free-text comment is visible
only to its author and to the database.

### DELETE /api/v1/discoveries/{runId}/feedback

Withdraw the caller's **own** rating of one target. Requires `viewer`: the
delete is keyed on the caller, so it cannot reach anyone else's rating.

```bash
curl -X DELETE http://localhost:8080/api/v1/discoveries/507f1f77bcf86cd799439013/feedback \
  -H "Content-Type: application/json" \
  -d '{"target_type": "insight", "target_id": "churn-1"}'
```

Idempotent: withdrawing a rating you do not have returns `200` with the
finding's current state, because that is the state you asked for. The response
is the same shape as above, with the totals after the withdrawal.

### GET /api/v1/discoveries/{runId}/feedback/records

List every feedback **record** of a run — authors and comments included.
Requires `admin`, because it names who rated what and carries their free text,
which the aggregate listing above deliberately does not. Like the writes, it is
authorised against the project the run belongs to, so an admin of another
organisation gets a `403` rather than another org's readers and their comments.

```bash
curl http://localhost:8080/api/v1/discoveries/507f1f77bcf86cd799439013/feedback/records
```

```json
{
  "data": [
    {
      "id": "507f1f77bcf86cd799439014",
      "project_id": "507f1f77bcf86cd799439011",
      "discovery_id": "507f1f77bcf86cd799439013",
      "user_id": "auth0|abc123",
      "target_type": "insight",
      "target_id": "churn-1",
      "rating": "dislike",
      "comment": "This metric definition is wrong for our game",
      "created_at": "2026-12-01T10:30:00Z"
    }
  ]
}
```

Sorted by `(target_type, target_id, user_id)`. This is where the `id` the
delete below takes comes from: the aggregate reads carry no other reader's
record, so for anyone else's rating — and for a rating written before ratings
had authors, which no reader's `mine` returns — this is the only way to learn
it.

### DELETE /api/v1/feedback/{id}

Delete one feedback record by its id, **whoever wrote it**. Requires `admin`.
This is how another reader's rating is removed. Get the `id` from the records
listing above.

```bash
curl -X DELETE http://localhost:8080/api/v1/feedback/507f1f77bcf86cd799439014
```

---

## Pricing

### GET /api/v1/pricing

Get current LLM and warehouse pricing configuration. Auto-seeded from provider defaults on first startup.

```bash
curl http://localhost:8080/api/v1/pricing
```

### PUT /api/v1/pricing

Update pricing (e.g., if your negotiated rates differ from defaults).

```bash
curl -X PUT http://localhost:8080/api/v1/pricing \
  -H "Content-Type: application/json" \
  -d '{
    "llm": {
      "claude-sonnet-4": {"input_per_million": 2.5, "output_per_million": 12.0}
    }
  }'
```

---

## Connection Testing

### POST /api/v1/projects/{id}/test/warehouse

Test the warehouse connection for a project.
Spawns the agent with `--test-connection warehouse` to validate using the agent's IAM context.

```bash
curl -X POST http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/test/warehouse
```

```json
{
  "data": {
    "success": true,
    "provider": "bigquery",
    "datasets": ["events_prod"]
  }
}
```

On failure:

```json
{
  "data": {
    "success": false,
    "error": "bigquery: cannot access dataset events_prod: googleapi: Error 403: Access Denied"
  }
}
```

`warehouse_id` picks the data source to test; empty tests the primary.

**Testing a connection before it is saved.** With a JSON body, the route tests that connection in place of the saved one, and saves nothing. The response is the same. An empty `credential` uses the saved credential, for editing a connection whose password is kept. A project with no warehouse yet tests the body as its primary. Unlike a saved warehouse, an unsaved one may leave `datasets` empty, since choosing them is usually the next step.

```bash
curl -X POST 'http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/test/warehouse' \
  -H 'Content-Type: application/json' \
  -d '{"warehouse": {"provider": "postgres", "datasets": ["public"], "config": {"host": "db.example.com", "database": "analytics", "user": "reader", "auth_method": "password"}}, "credential": "..."}'
```

The agent connects, not the API, so the API stores the body in the `warehouse_candidates` collection for that one run, passes the agent `--candidate <id>`, and deletes it when the run ends, whatever the result. A TTL index removes any row left behind after ten minutes.

### POST /api/v1/projects/{id}/warehouse/schemas[?warehouse_id=]

List the schemas the warehouse account can read, for choosing a connection's datasets. Takes the same optional body as `POST /test/warehouse`, so it works before the connection is saved. Spawns the agent with `--list-schemas`. Requires the same permission as the connection tests.

```json
{
  "data": {
    "success": true,
    "supported": true,
    "schemas": ["public", "sales"]
  }
}
```

PostgreSQL, Redshift, Snowflake and SQL Server read `information_schema.tables`, which only shows tables the account can access, leaving out the system schemas. Other providers answer `"supported": false` with an empty `schemas` list. A failure answers `"success": false` with an `error`, as the connection test does.

### POST /api/v1/projects/{id}/test/llm[?layer=<key>]

Test an LLM connection for a project.
Spawns the agent with `--test-connection llm` to validate credentials and model access.

`layer` picks one layer's provider entry and model. Omitted — or set to
`default` — tests the project's default layer, which is what this endpoint has
always done. The `--layer` flag is then **omitted** from the agent invocation,
so a per-layer test against an agent image older than the API degrades to the
default rather than failing on an unknown flag. An unknown layer key returns
`400` here rather than reaching the agent.

```bash
# the default layer
curl -X POST http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/test/llm

# one layer's own entry and model
curl -X POST 'http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/test/llm?layer=exploration'
```

```json
{
  "data": {
    "success": true,
    "layer": "exploration",
    "provider_id": "deepinfra",
    "provider": "litellm",
    "model": "deepseek-v4.1-flash"
  }
}
```

---

## Secrets

### PUT /api/v1/projects/{id}/secrets/{key}

Create or update a per-project secret. The value is encrypted at rest.

```bash
# Set LLM API key
curl -X PUT http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/secrets/llm-api-key \
  -H "Content-Type: application/json" \
  -d '{"value": "sk-ant-api03-..."}'
```

### GET /api/v1/projects/{id}/secrets

List secrets for a project. Returns **masked values only** — full values are never exposed via the API.

```bash
curl http://localhost:8080/api/v1/projects/507f1f77bcf86cd799439011/secrets
```

```json
{
  "data": [
    {
      "key": "llm-api-key",
      "masked": "sk-ant***DwAA",
      "updated_at": "2026-03-14T10:00:00Z"
    }
  ]
}
```

**Note:** There is no DELETE endpoint for secrets. Secrets are removed manually via cloud console, CLI, or direct database access. This is intentional to prevent accidental deletion.

---

## Ask Sessions

A conversation with the Ask agent. A session belongs to the person who started it: every lookup is scoped on `(project_id, user_id, session_id)`, so another user's conversation reads as `404` rather than `403` — the wrong tier is a `403`, the wrong scope is a `404`, and somebody else's conversation is scope.

Sessions written before per-user scoping existed (owner: the anonymous subject) stay readable by everyone, so a deployment that has since turned authentication on does not hide rows people were already reading.

A session also carries a **surface** (`ask` by default). `GET /api/v1/projects/{id}/ask/sessions` accepts `?surface=` to list one surface's conversations; omitted, it lists `ask`, which is every session this endpoint has ever returned, including rows written before the field existed. An unrecognised surface is a `400`. See [Ask sessions](../concepts/ask.md#which-surface-a-conversation-is-on).

### PATCH /api/v1/projects/{id}/ask/sessions/{sessionId}

Rename a conversation. Requires `viewer`: a user who can hold a conversation can name it, and the ownership key stops a viewer touching anyone else's.

Advertised in discovery as the `ask_session_rename` feature, so a client can hide the control on a deployment that predates it.

```bash
curl -X PATCH http://localhost:8080/api/v1/projects/$PID/ask/sessions/$SID \
  -H 'Content-Type: application/json' \
  -d '{"title": "Q3 churn"}'
```

```json
{"data": {"id": "...", "title": "Q3 churn"}}
```

The title is trimmed, must be non-empty (`400` otherwise), and is capped at 200 **characters** — counted in runes, so a title in a non-Latin script gets the same allowance as an English one and truncation never splits a character.

The response echoes the **stored** title, not the submitted one, so a client renders a truncated title as truncated instead of drifting from the document until the next reload.

Returns `404` for an unknown session, one in another project, or one belonging to another user — including when a concurrent `DELETE` lands between the request and the write.

---

## Bookmark Lists

Named collections of insights and recommendations.
Every list and bookmark is scoped by `(project_id, user_id)` where `user_id` comes from the authenticated principal — `"anonymous"` under the default no-auth setup.

### POST /api/v1/projects/{id}/lists

Create a bookmark list.

**Request body:**

```json
{"name": "Retention ideas", "description": "optional", "color": "#2b7"}
```

**Response 201:**

```json
{
  "id": "...",
  "project_id": "...",
  "user_id": "anonymous",
  "name": "Retention ideas",
  "description": "optional",
  "color": "#2b7",
  "item_count": 0,
  "created_at": "2026-04-17T…",
  "updated_at": "2026-04-17T…"
}
```

Returns `400` if `name` is empty or longer than 200 characters.

### GET /api/v1/projects/{id}/lists

List the caller's lists for this project, newest-updated first.
Each entry includes `item_count`.

### GET /api/v1/projects/{id}/lists/{listId}

List detail. Response includes an `items` array where each entry is:

```json
{
  "bookmark": {"id": "...", "target_type": "insight", "target_id": "...", ...},
  "target": { /* full insight or recommendation document */ }
}
```

If a bookmarked target has been deleted from the source collection, `target` is omitted and `deleted: true` is set — the dashboard renders these as "[removed]" placeholders.

Returns `404` if the list does not exist or is not owned by the caller.

### PATCH /api/v1/projects/{id}/lists/{listId}

Partial update. Only provided fields change; `created_at` is never touched.

```json
{"name": "New name"}
```

Returns `400` on empty `name`, `404` on wrong owner.

### DELETE /api/v1/projects/{id}/lists/{listId}

Deletes the list and cascades to every bookmark in it. The underlying insights and recommendations are untouched. Returns `404` on wrong owner.

### POST /api/v1/projects/{id}/lists/{listId}/items

Add a bookmark. **Idempotent** — calling with the same `(target_type, target_id)` that already exists in the list returns the existing bookmark.

```json
{"target_type": "insight", "target_id": "...", "discovery_id": "...", "note": "optional"}
```

`target_type` must be `"insight"` or `"recommendation"`. Returns `404` if the list is not owned by the caller.

### DELETE /api/v1/projects/{id}/lists/{listId}/items/{bookmarkId}

Remove a bookmark. Returns `404` if the bookmark is in a different list or not owned by the caller.

### GET /api/v1/projects/{id}/bookmarks?target_type=insight&target_id=...

Reverse lookup used by the dashboard's Add-to-list menu. Returns an array of list IDs (scoped to the caller) that currently contain the given target. Empty array when the target is not bookmarked.

---

## Read Marks

Per-user state for which insights and recommendations the caller has already opened.

Every route here requires only `viewer`, for the same reason the feedback
routes do: each record is keyed by `(project_id, user_id, target_type,
target_id)`, so a caller admitted by the route can only ever mark its own.

### POST /api/v1/projects/{id}/reads

Mark a target read. Idempotent — repeated calls refresh `read_at` without creating duplicates, enforced by a unique compound index on `(project_id, user_id, target_type, target_id)`.

```json
{"target_type": "insight", "target_id": "..."}
```

### DELETE /api/v1/projects/{id}/reads

Mark a target unread. Same body shape as above. Idempotent: returns `200` whether or not a mark existed.

### GET /api/v1/projects/{id}/reads?target_type=insight

Returns the target_ids the caller has read, as a flat array of strings. List pages use this to apply greyed-out styling to read rows without fetching full mark documents.

```json
["ins-1", "ins-2", "ins-5"]
```

---

## Error Responses

All error responses follow the same format:

```json
{"error": "descriptive error message"}
```

Common HTTP status codes:

| Status | Meaning |
|--------|---------|
| `200` | Success |
| `201` | Created |
| `202` | Accepted (async operation started) |
| `400` | Bad request (invalid input) |
| `404` | Not found |
| `409` | Conflict (e.g., discovery already running) |
| `500` | Internal server error |

### Errors from the dashboard proxy

The dashboard serves `/api/*` by proxying it to the API ([Architecture](../concepts/architecture.md)), so a request can fail before the API is ever asked. The proxy answers those in the same format, with a `code` of its own — the API returns neither:

| Status | `code` | Meaning |
|--------|--------|---------|
| `413` | `proxy_request_too_large` | The request declared a `Content-Length` over the dashboard's [request body ceiling](configuration.md#dashboard). Refused by the proxy; the API was not contacted. |
| `413` | `proxy_incomplete_body` | The request body did not reach the API in full: it declared a length it then did not deliver, or the client stopped sending part-way. |
| `502` | `proxy_upstream_unreachable` | The proxy got no answer from the API — connection refused, DNS failure, a reset socket, or nothing within its 20-minute response timeout. |
| `501` | `proxy_unsupported_transfer_coding` | The request's `Transfer-Encoding` names a coding the proxy cannot forward. Only `chunked` is supported — send the body uncompressed; nothing between the proxy and the API decompresses a request body, `Content-Encoding` included. |

`details`, where present, carries the transport error code (`ECONNREFUSED`, `UND_ERR_SOCKET`, …) and never the underlying message, which can name the API's cluster-internal address.

The proxy does not cancel an upstream request when the client disconnects ([#655](https://github.com/decisionbox-io/decisionbox-platform/issues/655)), so a request abandoned mid-flight still reaches the API in full and is carried out.

A `502` does **not** mean the request was never carried out. A socket that drops after the API has committed a write is indistinguishable from one that never delivered the request, and the API writes before it answers — so a client that retries on a `502` can repeat a mutation the API already applied. Treat the outcome as unknown and check before resending a non-idempotent request.

## Next Steps

- [Configuration Reference](configuration.md) — All environment variables
- [CLI Reference](cli.md) — Agent command-line flags
- [Data Models](data-models.md) — Insight, Recommendation, Discovery models
