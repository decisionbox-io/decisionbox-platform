# Configuration Reference

All DecisionBox services are configured via environment variables. This page lists every variable, its default, and which service uses it.

## Agent

The agent (`decisionbox-agent`) is a standalone binary that runs discovery. It reads project configuration from MongoDB but needs environment variables for infrastructure access.

### Required

| Variable | Default | Description |
|----------|---------|-------------|
| `MONGODB_URI` | *(required)* | MongoDB connection string. Examples: `mongodb://localhost:27017`, `mongodb+srv://user:pass@cluster.mongodb.net` |
| `MONGODB_DB` | `decisionbox` | MongoDB database name. Must match the API's database. |

### Secret Provider

The agent reads LLM API keys and warehouse credentials from a secret provider. These are configured per-project via the dashboard.

| Variable | Default | Description |
|----------|---------|-------------|
| `SECRET_PROVIDER` | `mongodb` | Which secret provider to use. Options: `mongodb`, `gcp`, `aws`, `azure` |
| `SECRET_NAMESPACE` | `decisionbox` | Namespace prefix for all secrets. Prevents conflicts in shared cloud accounts. |
| `SECRET_ENCRYPTION_KEY` | *(empty)* | Base64-encoded 32-byte AES key for MongoDB secret provider. Generate with: `openssl rand -base64 32`. If empty, secrets are stored in plaintext (with warning). |
| `SECRET_GCP_PROJECT_ID` | *(empty)* | GCP project ID. Only required when `SECRET_PROVIDER=gcp`. |
| `SECRET_AWS_REGION` | `us-east-1` | AWS region. Only used when `SECRET_PROVIDER=aws`. |
| `SECRET_AZURE_VAULT_URL` | *(empty)* | Azure Key Vault URL (e.g., `https://my-vault.vault.azure.net/`). Only required when `SECRET_PROVIDER=azure`. |

### LLM Behavior

| Variable | Default | Description |
|----------|---------|-------------|
| `LLM_MAX_RETRIES` | `3` | Number of retries on LLM API errors (rate limits, timeouts). Set to `0` for no retries. |
| `LLM_TIMEOUT` | `300s` | HTTP timeout per LLM API call. Go duration format: `30s`, `2m`, `5m`. Read by the agent at startup and threaded through to every provider as `cfg["timeout_seconds"]`. Per-project `timeout_seconds` in the LLM config (dashboard) overrides this when set. Invalid or zero values fall back to the `300s` default. The API process reads the same env var but with no default — when unset, each provider keeps its own hard-coded fallback (60s for Claude direct API, 5m for OpenAI/Bedrock/Vertex/Azure Foundry, 15m for Ollama (reasoning-on local generations want a longer window)); see the API Configuration section below. |
| `LLM_RETRY_MAX_ATTEMPTS` | `2` | Total attempts (first call + retries) for a transient LLM failure — 5xx, 499, timeouts, network errors. Exponential backoff from `LLM_RETRY_BASE_BACKOFF` (`5s`), capped at 60s. `1` disables retries. |
| `LLM_RETRY_CAPACITY_MAX_ATTEMPTS` | `6` | Total attempts when the failure is a capacity error — rate limited, throttled, overloaded or "model busy" (HTTP 429 / 503 / 529 or the provider's typed equivalent). These clear when the upstream queue drains, so they get a longer budget than `LLM_RETRY_MAX_ATTEMPTS` (about two minutes of backoff by default). It only ever widens the generic budget. |
| `LLM_REQUEST_DELAY_MS` | `1000` | Delay between consecutive LLM calls in milliseconds. Helps with rate limiting and cost control. Set to `0` for no delay. |
| `RECOMMENDATION_PARSE_MAX_RETRIES` | `1` | How many corrective re-prompts the recommendation phase issues when a response yields zero parseable recommendations. The retry fires only on a genuine parse failure (never on a partial success or a legitimately empty result), so it costs nothing on the happy path. Set to `0` to disable. |
| `ANALYSIS_PARSE_MAX_RETRIES` | `1` | How many corrective re-prompts an analysis area issues when a non-empty response yields zero parseable insights. The first analysis call is always a plain request (byte-identical for large models); only the retry adds a schema-constrained format where the provider supports it. The retry fires only on a genuine parse failure — never on a legitimately empty area — so it costs nothing on the happy path. Set to `0` to disable. Analysis insights are also parsed per-item and type-coerced, so a single malformed insight is dropped and counted rather than zeroing the whole area even without a retry. |
| `ANALYSIS_STRUCTURED_OUTPUT` | `true` | Whether the first analysis call carries the insight response schema, where the provider supports structured output. The schema is where the per-field rules live — among them that a number read from the rows is declared in `figures` and referenced by key rather than typed into the prose — so with it off those rules reach the model only through the prompt. Set to `false` to restore the previous call shape, a plain chat on attempt 0 with the schema attached on a corrective retry alone; the tolerant per-item parser is the net either way. This is the one analysis change that alters the *shape* of a call rather than its text (on the Anthropic wire a response format is a forced tool's input schema), which is why it is reversible without an image rebuild. The agent runs as a separate container, so this is forwarded from the API process to spawned agent containers automatically. |
| `ANALYSIS_REPAIR_MAX_ROUNDS` | `2` | How many corrective re-prompts an individual insight gets when a quantifier claim it declared is contradicted by the rows of the exploration step it cited. The analysis model declares what each *only / every / largest / Nth / has N values* statement rests on, the agent evaluates that predicate in Go over the step's full rows, and a claim the rows refute is handed back with the reason — including the rows that refuted it — for one insight to be rewritten. Every check is re-run on the rewrite, and a round is discarded unless every formerly-refuted claim it still declares now **holds**: it is discarded if it contradicts more of its evidence than the original, if it keeps the sentence and merely deletes the declaration, or if the claim survives but only evaluates *undecidable* — pointing a claim at an uncited step or naming a column the rows do not carry makes the evaluator decline rather than refuse, which exempts the claim from checking instead of making it true. The rewrite may not change the insight's `source_steps`. When the rounds are spent and the claim is still refuted, **the sentence is removed and the rest of the finding is kept** — the document is never dropped for one bad sentence; a claim that is the finding's own headline has no sentence to remove, so it ships recorded as unrepaired with its verdict attached. A declaration the evaluator cannot read is never reported as a failure: a cardinality claim with no positive `count`, a monotonic claim whose `trend` is not exactly `increasing` or `decreasing` or that declares no `order_by`, a rank claim whose `order` is not `asc` or `desc`, a filter naming a column the rows do not carry, and a top-N over a capped result whose rows are not in the claimed order all settle as *undecidable*. Absent metadata read as an assertion would refute a sound sentence and send it through repair over nothing the rows said. A monotonic claim is the clearest case: a trend is a statement about an order, the rows arrive in whatever order the warehouse chose, and nothing asked for one — so the agent sorts by the claim's own `order_by` column before checking, and declines when it is absent, non-numeric, tied, or the same column the trend is about (which would make every series pass). A refuted claim that leaves undeclared and was never a sentence in the body is recorded as **withdrawn**, not repaired — the declaration was about nothing the document said, so nothing was corrected and the count of repairs stays honest. Set to `0` to disable the re-prompting, which leaves the two repairs that need no model: a count the agent computed is substituted directly, and a still-refuted sentence is removed. Costs nothing on the happy path — repair only runs on an insight whose own cited evidence contradicts it, and the per-area counters `insights_repaired`, `insights_claims_dropped`, `insights_unrepaired` and `analysis_repair_rounds` are all omitted when it never fires. The agent runs as a separate container, so this is forwarded from the API process to spawned agent containers automatically — including `0`, which is how the rewrite is switched off. |
| `DISCOVERY_TRACE` | _unset_ | Emits the evidence chain behind each shipped claim as structured log lines, for diagnosing a finding that turns out to be wrong. Four events: `query` (per executed step — the SQL, row count, fidelity caveats, and how many of the result's rows the digest reproduces verbatim), `exposure` (per analysis area and step, how much of that step's result the prompt actually shows — a step that returned 150 rows and shows 10 can support "the top 10 are …" and not "there are 10 of them", and the digest reads the same either way), `claim` (every declared quantifier claim with the verdict Go reached) and `insight` (one line per shipped finding naming the steps it cited and what repair did to it). Anything other than a truthy value leaves it off, and with it off none of this work is done — the events are built only when the gate is set, so an operator who has never heard of this variable pays nothing. Intended for a diagnostic run, not for production: `query` and `exposure` emit one line per step and per area-step pair. The agent runs as a separate container, so this is forwarded from the API process to spawned agent containers automatically; without that an operator could set it on the API and get no trace lines from the run that actually does the work. |
| `EXPLORATION_MAX_OUTPUT_TOKENS` | `4096` | Per-step output-token ceiling for the exploration LLM call on **non-reasoning** models (the effective budget is the smaller of this and the model's catalogued output cap). The default is conservative so the reservation can't overflow a small-context deployment (e.g. an 8K/4K Ollama `num_ctx`). For a **reasoning-effective** model (the analysis LLM is catalog-flagged as reasoning, or the operator enabled the *Enable reasoning* toggle) the exploration ceiling is instead raised toward `16384` and budgeted against the model window (`window − input − margin`), so a long thinking block doesn't truncate the action to empty; setting this variable *above* `16384` raises that reasoning ceiling too. Non-reasoning models and large models are unaffected by the reasoning path. |
| `ANALYSIS_MIN_OUTPUT_TOKENS` | `8192` | Floor on the output-token budget the analysis and recommendation phases request. Each phase caps `max_tokens` at `context_window − input − reserved − margin` so `input + output` never exceeds the model window (see the note below); this floor stops a very large input from squeezing the output to zero. When even the floor won't fit, the request may still be rejected and the adaptive context-overflow retry recomputes a fitting `max_tokens` from the model's own error. Set to `0`/blank to keep the default. |
| `DISCOVERY_PRIOR_CONTEXT_SHARE` | `0.20` | Share of the available input window that what the project already knows — its accumulated findings — may occupy in every prompt. A share rather than a number of findings, because the right number depends on the model: the same count is a waste of a large window and an overflow on a small one. The count is computed per run from the effective window and the measured prompt, so a large-window model is told far more about the project than a small one, and a window too small to hold any of it is told none rather than being pushed past its limit. The block is sized for the **tightest** of the models that receive it (exploration, analysis, recommendations can each run a different one), so a small analysis model lowers it for all three. This is a floor: see the next row. Lower it toward `0.05` if prompt cost is the binding constraint; `0` switches the block off entirely. **On a non-English corpus, lower it.** Every budget on this path is measured with the tokenizer-free `runes/4` estimate, which under-counts real Turkish retail text by about 1.9×: one measured production run assembled a prompt the estimate put at 69,000 tokens and the provider charged 129,000 for, and its largest call reached 157,628 real input tokens against a 200,000-token window where the arithmetic intended 153,000. It did not overflow and the adaptive context-overflow retry is the net behind it, but the 15% margin `llm.Budget` reserves for the estimate does not cover an error that size. Until the estimate itself is fixed, a deployment whose content is not English should treat the default as roughly twice as generous as it reads. |
| — (same variable, scaled) | up to `0.40` | The share above is doubled, at most, as the investigation saturates. A project whose last run added almost nothing genuinely new (`marginal_ratio` near zero in the convergence history) is told MORE of what is already known, because not knowing is what produces the repetition; a project still finding new things keeps the floor and spends its window on evidence. Bounded at twice the configured share, so no measurement can push composed context past twice what the operator chose. A run with no convergence recorded yet gets the floor — an early run is not a saturated one. |
| `DISCOVERY_CONTEXT_PROVIDER_SHARE` | `0.25` | Share of a prompt's **remaining** headroom — what is free once the prompt that exists has been measured — offered to each registered context provider as a token budget. A share of the remainder rather than of the window because by the time providers are asked, the prompt already holds the schema catalog and the query evidence. A retrieval provider that can scale with the window sizes itself from this; a provider that returns a fixed handful of items is bounded by its own top-N instead, so the two no longer compete for the same slots. Zero headroom — or a share of zero — means the providers are not asked at all, and the prompt carries no composed context from any of them: adding a section to a prompt already at its window is the overflow this sizing exists to prevent. |
| `DISCOVERY_CONTEXT_RETRIEVAL_TIMEOUT` | `10s` | Bound on assembling every context provider's section for one prompt. Go duration format. Load-bearing rather than housekeeping: a timeout here degrades to *no section* with a warning, so a bound too tight for a budget-sized retrieval — which embeds a query, searches the vector store and hydrates the documents it hit — does not slow the prompt down, it silently empties it. Raise it for a deployment whose vector store or embedding endpoint is further away; `0` or an unparseable value keeps the default. |
| `DISCOVERY_DOCUMENT_DEDUP_MINSCORE` | `0.88` | Cosine-similarity floor above which one insight or recommendation is treated as a restatement of another and marked `duplicate_of` — both against earlier runs and against the run's own other documents. Marked documents are then excluded from the insight and recommendation list and count endpoints by default, and reachable with `include_duplicates=1`. The default is measured rather than chosen: on 589 real documents from 30 runs the previous hard-coded `0.95` marked **one** cross-run duplicate, while `0.88` marks 20 — and reading the pairs by hand, above `0.88` the marks are near-verbatim rewordings while below it they start including findings merely *about* the same subject with different figures, where hiding one hides a different claim rather than a repetition. Raise it toward `0.92` if your corpus reports the same subject from genuinely different angles; lower it toward `0.85` to catch more rewording at the cost of some wrong marks (every mark stays reachable, with its score). Bounded to `(0, 1]` — cosine cannot exceed 1, so a larger value would silently disable the check and look exactly like a check that found nothing, and a non-positive one would mark everything; either way the default is used instead. |
| `DISCOVERY_CONSOLIDATION_ENABLED` | `true` | Master switch for the mid-run consolidation pass (Phase 4.4), which clusters each analysis area's fresh findings against each other and against what the earlier areas reported, has the configured adjudicator decide which of a cluster restates which, and marks the restatements `duplicate_of` before validation spends its budget on them. On by default, because the measured case for it is that a large share of a run's findings restate another one and leaving it off would mean the budget keeps being spent on them until someone opts in. Set it to a falsy value for the previous behaviour, where restatements are found only by the end-of-run check at Phase 9: the similarity floors are thresholds, not switches, so neither can express "do not consolidate at all". Note that the pass needs the embedding provider — similarity is the only way a pair is proposed, so a finding with no vector is proposed in no pair and an embedding outage costs a run its consolidation rather than its findings. Worth knowing before you leave it on: a mark here costs that finding its validation verdict and its place in recommendation generation, where before this it only hid a row behind an expandable canonical. Forwarded from the API process to spawned agent containers automatically. With no adjudicator registered the pass still runs and falls back to the same similarity rule Phase 9 uses, one pass in document order. |
| `DISCOVERY_CONSOLIDATION_MAX_CLUSTERS` | `60` | Ceiling on how many clusters one analysis area sends to the adjudicator, and so on what the pass can cost. Each call's prompt is bounded by the layer's input window, but the *number* of calls grows with the cluster count, so a pathological area — many findings, all overlapping — could otherwise spend several times what the analysis call that produced them did; the feature's acceptance target is under 1% of a run's tokens. Clusters past the ceiling are not dropped: they fall through to the same similarity rule Phase 9 uses, which is the behaviour a deployment has today, and the ceiling is logged when it bites because an area that reaches it is either a real finding about the playbook or a bug upstream. Deliberately generous — four measured runs proposed about thirty candidate pairs per *run*, so sixty per area is far above anything observed. A non-positive value means **no ceiling**, which is treated as a deliberate operator choice rather than a typo: the pass is still bounded per call by the input window. Forwarded from the API process to spawned agent containers automatically. |
| `DISCOVERY_CONSOLIDATION_ADJUDICATION_MINSCORE` | `0.80` | Cosine-similarity floor a pair must clear to be **related** — and so to pull both findings into a cluster the adjudicator is asked about. Not a promise about every pair it then decides: a cluster is a star over the relations, and the adjudicator is shown every member of it, so two findings that did not clear this floor against each other can still arrive together by both clearing it against the same seed. What it gates is which pairs build a star — as against `DISCOVERY_DOCUMENT_DEDUP_MINSCORE` above, which is the floor at which a pair is **folded** with no model in the loop. Two floors because the two questions differ: the fold floor is what the product may act on by itself, while this one only decides what the adjudicator is asked about, and the adjudicator can say no. It sits below the fold floor on purpose. The pairs that need a judgement rather than a threshold are exactly the ones a threshold cannot settle — a finding whose entire claim is one row of another's table keeps 0.71-0.87, because the surrounding prose differs — and those used to be proposed by scanning the figures out of a finding's text, which read numerals with no idea what they measured. The judgement is the model's now, and this floor is what carries the pairs to it. `0.80` is measured: on two field runs of one project the three folds that scan was earning its place for scored 0.814, 0.831 and 0.858, and `0.80` reaches all three at 16-17 adjudications a run against 0-3 at the fold floor. **Raising this narrows which pairs are eligible**, which is the lever to reach for before the fold floor — raising that one instead changes what gets suppressed automatically, a different thing. Note that fewer eligible pairs is not always fewer calls: clusters are stars over the surviving relations, so removing a pair can split one star into two and send *more* clusters to the adjudicator — a four-finding star at `0.80` splits in two at `0.88`. `DISCOVERY_CONSOLIDATION_MAX_CLUSTERS` is the hard limit on calls per area. Setting it above the fold floor is allowed and leaves pairs that are folded without ever being asked about; the community rule still runs for those. Bounded to `(0, 1]`, falling back to the default outside it, for the reason the fold floor is. Forwarded from the API process to spawned agent containers automatically. |

### Discovery Run Budget

| Variable | Default | Description |
|----------|---------|-------------|
| `DISCOVERY_MAX_DURATION` | `24h` | In-agent ctx cap on a single discovery run. Go duration format: `2h`, `24h`, `168h`. Acts as a runaway-loop safety net — per-step budgets (warehouse `QueryTimeout`, `LLM_TIMEOUT` + `LLM_RETRY_*`, per-table schema timeout) are what keep stuck operations responsive within a run. Set to `0` to disable the in-agent cap entirely for installs that prefer to rely solely on per-step budgets (typical for very large warehouses with multi-hour SQL scans). Invalid or negative values log a warning and fall back to `24h`. The tail-end persistence step (Mongo writes, embed/index, status update) always runs under its own 10-minute budget regardless of this setting, so a completed run is never lost to a deadline. **Must coexist with `AGENT_JOB_TIMEOUT_HOURS` on the API side:** the API's K8s Job `ActiveDeadlineSeconds` and the subprocess watcher are driven by `AGENT_JOB_TIMEOUT_HOURS`, so the agent is killed outright at that wall-clock cap regardless of `DISCOVERY_MAX_DURATION`. Keep `DISCOVERY_MAX_DURATION` < `AGENT_JOB_TIMEOUT_HOURS` so the in-agent cap fires first and the agent saves partial results gracefully. For multi-hour SQL, raise both consistently (e.g. `AGENT_JOB_TIMEOUT_HOURS=25` + `DISCOVERY_MAX_DURATION=24h`). |
| `DISCOVERY_CHECKPOINT_RETENTION` | `48h` | How long a run's checkpoints survive, as a TTL on the `discovery_checkpoints` collection and on the three that sit beside it: the per-completed-area `discovery_analysis_checkpoints`, the per-unfinished-area `discovery_analysis_drafts`, and the per-run `discovery_recommendation_checkpoints` — one setting for all four, because none of the other three is ever usable without an exploration prefix the run can replay. Go duration format. These are what make a crashed run resumable, so **this must exceed `DISCOVERY_MAX_DURATION`** — otherwise a long run's early checkpoints expire while it is still running, and a resume would re-explore the steps they covered. Raise the two together: with `DISCOVERY_MAX_DURATION=168h` set `DISCOVERY_CHECKPOINT_RETENTION=192h` or more, and with `DISCOVERY_MAX_DURATION=0` (cap disabled) pick a value above the longest run you expect. The default leaves roughly a day after a 24h run for an operator to notice the failure and resume it. Checkpoints are also deleted eagerly when a run completes or is cancelled, so the TTL only ever reclaims the rows of runs nobody came back to; the value is read at agent startup and a change takes effect on the next boot. Set it on the **API** process as well as the agent: the API forwards it to the agent Jobs/containers it spawns (alongside `DISCOVERY_MAX_DURATION`), so on the Docker and Kubernetes runners that is the only way it reaches the agent at all. |
| `DISCOVERY_PAUSE_DRAIN_TIMEOUT` | `30m` | How long an operator's pause request (`POST /api/v1/runs/{runId}/pause`) stands before it **lapses**. Go duration format. A pause is cooperative — the run finishes the step it is on, keeps that step's checkpoint and exits into `paused`, which is resumable — and the deadline is what bounds the wait: a request an agent can never honour, because it is wedged inside a long warehouse scan or has died, would otherwise stop the run hours later, unattended, long after the operator gave up watching. Past the deadline the agent ignores the request, the dashboard says it timed out, and a fresh request can be made. Sized so a legitimately slow step cannot trip it (one LLM call at `LLM_TIMEOUT` plus its retries, then a warehouse query). Set to `0` to disable the deadline entirely, for deployments that would rather wait out a multi-hour query. Read by the **API** process only: it stamps the resulting deadline onto the run document, so the agent needs no copy of this value and the two cannot disagree about it. |

### Validation

The LLM-native verifier + refuter run in Phase 4.5 (insights) and Phase 5.5 (recommendations) of every discovery. See [Insight validation](../architecture/insight-validation.md) for the architectural overview.

Each half's **per-round output ceiling is derived from the model that half runs on**, not from a literal, and is then bounded by that half's token envelope. Leaving `VALIDATION_VERIFIER_MAX_OUTPUT` / `VALIDATION_REFUTER_MAX_OUTPUT` unset is therefore the recommended configuration, and the two numbers below that look like their defaults are fallbacks for a model whose cap cannot be resolved. Where the **forced-final** call is cut off before it finishes a verdict, the stored `overall_reason` names the ceiling that was in force and what moves it — the model, the envelope, your own value, or a context window the request had already been reduced to fit. Follow that message rather than guessing at a knob: three of those four cases are untouched by any one setting. A cutoff on an ordinary round is recoverable — the loop tells the model to be briefer and carries on — so it is **not** recorded on the stored verdict at all. It goes into the agent's in-memory tool history, which a discovery surfaces only if debug logging was on (it reaches the next LLM prompt, recorded in `discovery_debug_logs`); `validation-replay --debug` prints it per round directly. If a verdict looks starved but names no ceiling, those are the two places to look.

A half whose **model thinks before it answers** is sized differently, because the thinking is generated output: it is billed inside `output_tokens` against the same round budget and the same envelope as the verdict. Its *default* envelope is multiplied by four before the quarter is taken — 120,000 for the verifier and 80,000 for the refuter, so the quarter stops bounding the ceiling below 30,000 and 20,000, and a model that accepts that much is asked for it — and its forced-final verdict reserves 16,384 rather than the 4,000 / 3,000 a direct answer fits in. An envelope **you** set is taken exactly as set and is not multiplied, which makes pinning one the opposite of generous: `VALIDATION_REFUTER_TOKEN_CAP=20000`, the shipped default written out, hands a thinking refuter a quarter of the envelope leaving it unset would have, a ceiling no higher than 5,000, and — since the reserve is never above the ceiling — a forced final of that same 5,000 rather than 16,384. Whether a half counts as thinking is its layer's reasoning setting, what the endpoint reported live, the catalog's flag, or a model family that thinks by default; `validation-replay` reports the resolved figures per half.

| Variable | Default | Description |
|----------|---------|-------------|
| `VALIDATION_REFUTER_ENABLED` | `true` | When `false`, only the verifier runs. The refuter side carries no weight in Combine() and every doc is stamped `refuter_disabled: true`. Useful when refuter telemetry shows ≤5% rejection rate and the cost isn't pulling its weight. |
| `VALIDATION_MAX_INSIGHTS_PER_RUN` | `30` | Run-level cap on validated insights. Insights are ordered by `affected_count` descending; surplus get `combined = "skipped_budget_cap"`. |
| `VALIDATION_MAX_RECOMMENDATIONS_PER_RUN` | `15` | Run-level cap on validated recommendations. |
| `VALIDATION_CONCURRENCY` | `1` | How many documents are validated at once. Validation is the longest phase of a run (each document runs a verifier and a refuter, several LLM rounds each). Raising it cuts wall-clock time roughly in proportion, but multiplies concurrent LLM calls and warehouse queries — keep it within your provider's request-rate limit and what the warehouse tolerates. Which documents are validated, and the result order, do not depend on it. |
| `VALIDATION_VERIFIER_MAX_ROUNDS` | `8` | Max LLM rounds per verifier run before forced-final. |
| `VALIDATION_VERIFIER_TOKEN_CAP` | `30000` | Soft cap on cumulative tokens (input + output) per verifier run. When exceeded, the loop bails to forced-final. It also **bounds what any one round may ask for to a quarter of this value** (integer division, so a cap below 4 produces a share of zero and the bound is skipped entirely — note that setting the cap to `0` does not disable validation, it removes this clamp and leaves the loop budgeting against an empty envelope) — a single request sized from a 128K-output model would swallow the whole envelope in one call, leaving nothing for the evidence gathering the loop exists to do. On a large-output model with no explicit `VALIDATION_VERIFIER_MAX_OUTPUT`, this quarter — not the model — is therefore what sets the ceiling. Two distinct things follow, and they are easy to conflate: raising this envelope raises that ceiling (a quarter of a larger number), **and** it leaves more of the envelope unspent, so a particular forced-final call can be granted more room up to whatever the ceiling then is. With an explicit output value below the quarter, that value sets the ceiling and raising the envelope cannot lift it — though it can still give a starved call more room beneath it. Below the quarter is necessary and not sufficient: an explicit value is also clamped to the resolved model (or layer) cap, so a 5,000-token override sits under the default 7,500 share and is still cut to 4,096 on a model whose own cap is 4,096. Follow the constraint the truncated verdict's own reason names rather than this row. |
| `VALIDATION_VERIFIER_MAX_OUTPUT` | *the verifier model's own output cap* | Per-round output ceiling for the verifier. **Unset means "as much as the verifier's model allows"**, bounded by a quarter of `VALIDATION_VERIFIER_TOKEN_CAP` (see that row). A value set here is honoured but clamped down to what the model accepts — an operator value above the model's cap is rejected by the provider and would fail every validation call on the project. `4000` is only the last-resort fallback for a model whose cap cannot be resolved; as a *default* it silently truncated the verdict of any model that needed more. Note that where **neither** live endpoint metadata nor the catalog supplies a cap, the resolution falls back to a generic figure rather than this model's own — a guess. A gateway alias that reports its cap is used as reported; `validation-replay`'s report says which of the four applied in `output_cap_source` (`live_metadata`, `catalog`, `generic_default`, or a layer `max_output_tokens` override that clamped below all of them). |
| `VALIDATION_REFUTER_MAX_ROUNDS` | `6` | Same as the verifier knob, refuter side. |
| `VALIDATION_REFUTER_TOKEN_CAP` | `20000` | Soft token cap for the refuter, bounding its per-round output ceiling to a quarter of this value in the same way. The loop *reserves* up to 3,000 output tokens out of this envelope for the forced-final verdict — 16,384 where the model thinks, and in either case the smaller of that figure and the resolved ceiling, so a model or an envelope that affords less reserves less — and *requests* the ceiling, subject to what the envelope still affords. A refuter that spends the envelope gathering evidence therefore reaches its forced final round with only that reserve, which is why a thinking model reserves the larger figure: 3,000 fits a plain verdict and is spent before a model that bills its thinking inside `output_tokens` starts writing one. Where a refuter verdict comes back `unverifiable` with a reason naming the output ceiling, do what that reason says: the ceiling can equally have been set by `VALIDATION_REFUTER_MAX_OUTPUT`, by the model, or by the adaptive context-overflow retry, and raising this envelope moves none of those. The message names the one constraint that was in force. |
| `VALIDATION_REFUTER_MAX_OUTPUT` | *the refuter model's own output cap* | Per-round output ceiling for the refuter, resolved exactly as the verifier's above, with `3000` as the last-resort fallback, and its envelope bound subject to the same integer-division caveat. |
| `VALIDATION_BUNDLE_SAMPLE_ROWS` | `50` | How many rows per source step the bundle samples for `read_step_rows`. |
| `VALIDATION_BUNDLE_CELL_CHAR_CAP` | `200` | Per-cell character cap on row values in the rendered bundle. Strings over the cap are truncated with an ellipsis. |
| `VALIDATION_REC_STEPS_TOKEN_BUDGET` | `12000` | Token budget for the union of source steps a recommendation bundle includes. Over-budget steps are omitted and `source_steps_truncated: true` is surfaced in the prompt. |
| `VALIDATION_ESTIMATE_TOKEN_RATIO` | `3.5` | Characters-to-token ratio used for the in-loop prompt-size estimate. Lower → more conservative budgeting. |
| `VALIDATION_MAX_READ_STEP_ROWS` | `200` | Per-call cap on the row count the `read_step_rows` tool returns. The agent may still ask for more; we silently clamp and the result carries `truncated: true` so the agent knows further rows are available. |
| `VALIDATION_NUMERIC_TOLERANCE` | `0.20` | Relative tolerance (±20% by default) for comparing a claim's quantitative figure against row evidence. Prevents rounding-noise rejections — e.g. a "27% spike" claim with evidence of 26.5% stays `supported`. Only applies to magnitude/figure components; ranking and superlative claims are exact-match. |
| `VALIDATION_MIN_SAMPLE_SIZE` | `30` | Minimum row population the refuter must observe before using a row as counter-evidence for a market-wide superlative claim. Below this, a contradicting outlier is dismissed (apples-to-apples — small-sample contradictions don't disprove the headline). |

### Discovery Clarifying Questions

After a discovery run, when the agent was genuinely uncertain about something a business analyst could resolve (an opaque code, an ambiguous column, a finding the verifier couldn't confirm), it can generate a short list of grounded clarifying questions.
This runs as a separate, best-effort hop *after* the run is finalized, with its own token and timeout budget, so it never affects the run's exploration step count or completion timing.
Generation is off by default and, where it is enabled, respects a per-project **Clarifying questions** toggle (Settings → Advanced, on by default).

| Variable | Default | Description |
|----------|---------|-------------|
| `DISCOVERY_QUESTIONS_ENABLED` | `false` | Master switch for question generation. Off by default. The agent runs as a separate container, so this is forwarded from the API process to spawned agent containers automatically. |
| `DISCOVERY_QUESTIONS_MAX` | `5` | Hard cap on the number of questions generated per run (after dedup against already-asked / already-answered questions). |
| `DISCOVERY_QUESTIONS_MAX_OUTPUT` | model's output cap | Optional ceiling on the single generation call. Unset, the phase uses the model's own output cap and budgets it against the context window, like the analysis/recommendation phases. Set it only to deliberately cap the spend — a value below what the response needs truncates it mid-JSON and the phase yields nothing. |
| `DISCOVERY_QUESTIONS_CONFIDENCE_MAX_PCT` | `50` | An insight/recommendation with confidence below this percentage is treated as "uncertain" and eligible to raise a question. Confidence is the score derived from the validation verdict (the stored number on documents written before the scorer shipped). Documents whose verdict is `validation_disabled` are excluded regardless: validation off is a run-level setting, so every finding of such a run derives the same never-checked score and the digest would otherwise name the whole run. |
| `DISCOVERY_QUESTIONS_PARSE_MAX_RETRIES` | `1` | How many times to re-prompt if the model's response can't be parsed as the questions envelope. |
| `DISCOVERY_QUESTIONS_TIMEOUT` | `3m` | Dedicated wall-clock budget for the questions hop, independent of `DISCOVERY_MAX_DURATION`. Go duration format. |

### Compounding Discovery (Discovery Ledger + reflection)

After a discovery run, a best-effort **reflection** hop consolidates the run into a persistent, per-project **Discovery Ledger** (coverage map, findings-with-substance and status, next-task queue, convergence signal) so the next run builds on it instead of re-treading it.
Like the clarifying-questions hop it runs *after* the run is finalized, with its own token and timeout budget, so it never affects the run's step count or completion timing.
Off by default; where enabled it respects a per-project **Reflection** toggle (Settings → Advanced, on by default).
Semantic dedup / trend detection and per-analysis-area retrieval of prior findings additionally require an embedding provider and a configured vector store.

The reflection answer is a *required* contract, not a menu: every run must return at least one durable **learning**, a run that surfaced a carried ledger finding **again** must re-judge at least one of them, and a project whose evolution mode is anything but `off` must propose at least one **next task or hypothesis**.
The demand is written into both the JSON schema (for providers with structured output) and the prompt (for every other provider), and it tracks the run — `off` still returns an empty next-task queue, and a re-judgement is asked for only where there is evidence to ground it and the evidence is on the page, never of a first run about findings it created itself, of a run that touched none of the project's history, or about a finding the prompt's cap left out.
Proposed domain-pack changes stay optional in every mode: they are warranted only by a signal that recurs across runs.

| Variable | Default | Description |
|----------|---------|-------------|
| `DISCOVERY_REFLECTION_ENABLED` | `false` | Master switch for the reflection / Discovery Ledger hop. Off by default. Forwarded from the API process to spawned agent containers automatically. |
| `DISCOVERY_REFLECTION_TIMEOUT` | `3h` | Dedicated wall-clock budget for the reflection hop, independent of `DISCOVERY_MAX_DURATION`. Go duration format. The hop re-judges every prior ledger finding, so its cost grows with the ledger; the default is deliberately generous so the per-call `LLM_TIMEOUT` and the agent Job's wall-clock kill (`AGENT_JOB_TIMEOUT_HOURS`) are the real bounds. Lower it only to cap spend, and keep it below the headroom `AGENT_JOB_TIMEOUT_HOURS` leaves above `DISCOVERY_MAX_DURATION` — the hop runs inside the same Job. |
| `DISCOVERY_REFLECTION_MAX_OUTPUT` | model's output cap | Optional ceiling on the single reflection call. Unset, the phase uses the model's own output cap and budgets it against the context window. Set it only to deliberately cap the spend — the reflection response re-judges every prior ledger finding, so it grows with the ledger, and a value below what it needs truncates it mid-JSON and yields no coverage, learnings or next-tasks. The re-judgement list the hop is shown is itself budgeted against the window, leaving room for the verdicts the findings this run saw again may produce, so neither side of the call is a fixed size. |
| `DISCOVERY_REFLECTION_PARSE_MAX_RETRIES` | `1` | How many times to re-prompt if the model's reflection response can't be parsed. |
| `DISCOVERY_LEDGER_MAX_FINDINGS` | `500` | Retention cap on a project's *active* ledger findings; least-valuable (resolved/refuted, oldest) are archived first. Archiving, not deleting: the investigation graph's links point at findings, so a delete at the cap would break them. An archived finding reaches no prompt and not the investigation view, still appears in the investigation graph as history, and is brought back into the active set if a later run sees it again. |
| `DISCOVERY_LEDGER_DEDUP_MINSCORE` | `0.85` | Cosine-similarity floor above which a new finding is treated as a semantic duplicate of a prior one (needs the embedding provider). Lower than `DISCOVERY_DOCUMENT_DEDUP_MINSCORE` on purpose, not by accident: this one **merges** two findings and bumps a seen-count, on text that is a finding's name and description, while that one **hides** a document, on a longer embedding text that scores higher for the same degree of relatedness. A harder action on longer text earns a stricter floor. |
| `DISCOVERY_LEDGER_TREND_DELTA` | `0.2` | Relative change in a finding's affected-count above which a re-sighting is marked `changed` (a trend) rather than merged. |

### Batch SQL Validation

The `--mode=validate-sql` run mode compile-checks a batch of SQL statements against a project's warehouse via the warehouse's native compile-only path (see the [CLI reference](cli.md)).

| Variable | Default | Description |
|----------|---------|-------------|
| `SQL_VALIDATION_MAX_STATEMENTS` | `500` | Maximum statements a single `validate-sql` job may carry. A batch over the cap fails the job (compile round-trips against the warehouse stay bounded). Set to `0` to disable the cap. |

### Vector Search (Qdrant)

The agent uses Qdrant to store and index embeddings during the discovery process.

| Variable | Default | Description |
|----------|---------|-------------|
| `QDRANT_URL` | *(empty)* | Qdrant gRPC endpoint (e.g., `qdrant:6334`). If empty, vector indexing is disabled. |
| `QDRANT_API_KEY` | *(empty)* | Optional API key for authenticated Qdrant instances. |
| `LIST_TABLES_TIMEOUT_SECONDS` | `120` | Deadline for the live table-name listing that populates the table picker (before a project is indexed, and on every `GET /schema-cache/tables?source=warehouse`). Raise it for very large warehouses (e.g. BigQuery, which makes a metadata call per table); set the same value on the API and agent so their deadlines match. |

### Telemetry

| Variable | Default | Description |
|----------|---------|-------------|
| `TELEMETRY_ENABLED` | `true` | Enable anonymous usage telemetry. Set to `false` to disable. See [Telemetry](telemetry.md) for details. |
| `DO_NOT_TRACK` | *(empty)* | Set to `1` to disable telemetry. Follows the [Console Do Not Track](https://consoledonottrack.com/) standard. |
| `TELEMETRY_ENDPOINT` | `https://telemetry.decisionbox.io/v1/events` | Telemetry collection endpoint. Override for self-hosted collection. |
| `TELEMETRY_FLUSH_INTERVAL` | `5m` | How often to send batched telemetry events. Go duration format: `30s`, `5m`, `1h`. |

### Operational

| Variable | Default | Description |
|----------|---------|-------------|
| `SERVICE_NAME` | `decisionbox-agent` | Service name that appears in log output. |
| `ENV` | `dev` | Environment. `dev` = human-readable console logs. `prod` or `production` = structured JSON logs. |
| `LOG_LEVEL` | `info` | Log verbosity. Options: `debug`, `info`, `warn`, `error`. |

### Agent CLI Flags

The agent also accepts command-line flags (typically set by the API when spawning):

| Flag | Required | Default | Description |
|------|----------|---------|-------------|
| `--mode` | No | *(empty)* | Alternate run mode: `index-schema`, `validate-doc`, or `validate-sql` (batch SQL compile-check). Empty runs discovery (the default). |
| `--project-id` | Yes | — | Project ID to run discovery for. |
| `--run-id` | No | — | Discovery run ID for live status updates. Set by the API. |
| `--areas` | No | *(all)* | Comma-separated analysis areas to run. Empty = all areas. Example: `--areas churn,monetization` |
| `--max-steps` | No | `100` | Maximum exploration steps. More steps = more comprehensive but slower and more expensive. |
| `--min-steps` | No | `0` | Minimum exploration steps before the agent accepts a `done` signal from the LLM. Early `done` signals are rejected (recorded as `complete_rejected`) and exploration continues. `0` disables the floor. Use on reasoning models (Qwen3, DeepSeek-R1, GPT-OSS) that terminate too early. **Always applied**, including on a run that can query a cube-shaped datasource: such a run also has tables (a source that cannot anchor may not run discovery alone), so the floor stays a valid coverage proxy. On those runs a no-new-signal rule is added *past* the floor and can only extend a run, never shorten it. See [Discovery lifecycle](../concepts/discovery-lifecycle.md). |
| `--skip-cache` | No | `false` | Force re-discovery of warehouse schemas (ignore cache). |
| `--enable-debug-logs` | No | `true` | Write detailed debug logs to MongoDB (TTL: 30 days). |
| `--test` | No | `false` | Test mode — limits analysis for faster runs. |
| `--test-connection` | No | *(empty)* | Test a provider connection and exit. One of `warehouse`, `llm`, `embedding`, `blurb-llm`. |
| `--job-id` | No | *(empty)* | Job `_id` when `--mode=validate-doc` (`validation_jobs`) or `--mode=validate-sql` (`sql_validation_jobs`). Ignored in other modes. |

---

## API

The API (`decisionbox-api`) is the REST server that manages projects, discoveries, and spawns agents.

### Required

| Variable | Default | Description |
|----------|---------|-------------|
| `MONGODB_URI` | *(required)* | MongoDB connection string. Must be the same database as the agent. |
| `MONGODB_DB` | `decisionbox` | MongoDB database name. |
| `PORT` | `8080` | HTTP listen port. |

### Secret Provider

Same variables as the agent — the API reads secrets to display masked values in the dashboard.

| Variable | Default | Description |
|----------|---------|-------------|
| `SECRET_PROVIDER` | `mongodb` | Same as agent. Must match. |
| `SECRET_NAMESPACE` | `decisionbox` | Same as agent. Must match. |
| `SECRET_ENCRYPTION_KEY` | *(empty)* | Same as agent. Must match. |
| `SECRET_GCP_PROJECT_ID` | *(empty)* | Same as agent. |
| `SECRET_AWS_REGION` | `us-east-1` | Same as agent. |
| `SECRET_AZURE_VAULT_URL` | *(empty)* | Same as agent. |

### Vector Search (Qdrant)

The API uses Qdrant to perform semantic searches and retrieval of indexed data.

| Variable | Default | Description |
|----------|---------|-------------|
| `QDRANT_URL` | *(empty)* | Qdrant gRPC endpoint (e.g., `qdrant:6334`). If empty, vector search is disabled. |
| `QDRANT_API_KEY` | *(empty)* | Optional API key. |

### LLM Behavior

The API talks to LLMs for `/ask`. Per-project LLM credentials and `timeout_seconds` are read from the project's LLM config (set in the dashboard); these env vars are deployment-wide defaults.

| Variable | Default | Description |
|----------|---------|-------------|
| `LLM_TIMEOUT` | *(provider-specific)* | HTTP timeout per LLM API call, applied to every registered provider. Go duration format: `30s`, `2m`, `15m`. Per-project `timeout_seconds` overrides this when set. When unset, providers use their hard-coded default (60s for Claude direct API, 5m for OpenAI/Bedrock/Vertex/Azure Foundry, 15m for Ollama (reasoning-on local generations want a longer window)). Raise this when long-form generations (e.g. executive summaries on Opus-class models) exceed 5 minutes. Same env var the agent reads — set it once on both containers. |

**No env vars are needed for `/ask` context budgeting.** The handler reads each model's published context window from its catalog entry (`MaxInputTokens`) and sizes the prompt against it automatically. Models with no declared window fall back to a conservative 32K. See [Ask: Token-Aware Context Budgeting](../concepts/ask.md) for the full algorithm and the typed error codes the dashboard branches on.

### Agent Runner

The API spawns the agent for each discovery run. Three modes:

| Variable | Default | Description |
|----------|---------|-------------|
| `RUNNER_MODE` | `subprocess` | How to spawn the agent. `subprocess` = exec.Command (local dev, agent binary must be in PATH). `docker` = spawn the agent as its own container from `AGENT_IMAGE` via the Docker engine (single-host / docker-compose). `kubernetes` = create a K8s Job per discovery (production). |

**Subprocess mode** — No additional configuration. The agent binary (`decisionbox-agent`) must be in the system PATH.

**Docker mode** — The API spawns each agent invocation as its own short-lived container from `AGENT_IMAGE`, on a configurable Docker network, and removes it on completion. Use it when the agent image must differ from the API image, or to mirror the production "API spawns the agent from an image" model on a single host without a cluster.

| Variable | Default | Description |
|----------|---------|-------------|
| `AGENT_IMAGE` | `ghcr.io/decisionbox-io/decisionbox-agent:latest` | Container image spawned per run (shared with kubernetes mode). A public or locally-built image works: if it is not present, the runner attempts to pull it and surfaces a clear error if the pull fails. The pull is sent with **no registry credentials**, so a private-registry image must be pre-pulled (or otherwise made available to the daemon). For AWS/EKS deployments, use the ECR mirror: `<account-id>.dkr.ecr.us-east-1.amazonaws.com/decisionbox-agent:<tag>` — EKS nodes pull from same-account ECR automatically via the node IAM role (no extra credentials needed when the ECR repo is in the same account as the cluster). |
| `AGENT_DOCKER_NETWORK` | `""` | Docker network the agent container joins so it can resolve `mongodb`, `qdrant`, and warehouse hosts by service name on the compose network. Empty = the engine's default network. For docker-compose, set it to the project's default network — `<project>_default`, where `<project>` defaults to the Compose directory name (so `decisionbox-platform_default` for a clone of this repo; confirm with `docker network ls`). |
| `DOCKER_HOST` | *(unset)* | Standard Docker variable selecting the engine endpoint. Unset = the default Unix socket `/var/run/docker.sock`, which must be mounted into the API container. |

The agent container receives the same Mongo / secret-provider / Qdrant / validation configuration the kubernetes runner forwards, including the LLM **behaviour** knobs (`LLM_TIMEOUT`, `LLM_MAX_RETRIES`, `LLM_REQUEST_DELAY_MS`, `LLM_RETRY_BASE_BACKOFF`, `LLM_RETRY_MAX_ATTEMPTS`, `LLM_RETRY_CAPACITY_MAX_ATTEMPTS`), plus passthrough (when set) of: AWS credentials (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_REGION`, `AWS_DEFAULT_REGION`), Azure credentials (`AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`), `ENV` / `LOG_LEVEL`, and the telemetry opt-out (`TELEMETRY_ENABLED`, `DO_NOT_TRACK`) so an opted-out deployment's agent containers stay opted out. LLM **API keys** are NOT forwarded — they are loaded per-project from the secret provider.

**GCP credentials are not auto-forwarded.** `GOOGLE_APPLICATION_CREDENTIALS` is a file path, and the runner cannot bind-mount that file into the spawned agent container (it knows only the path inside the API container, not the host path), so forwarding it would resolve to a missing file. For `SECRET_PROVIDER=gcp` / BigQuery in docker mode, give the agent credentials another way: the host's GCE metadata server / Workload Identity (reachable from the agent network), or a service-account key baked into or mounted onto a custom `AGENT_IMAGE`.

> **Security:** mounting the Docker socket grants the API root-equivalent access to the host. Docker mode is a local / single-host convenience — use the `kubernetes` runner in production.

**Kubernetes mode** — Additional configuration:

| Variable | Default | Description |
|----------|---------|-------------|
| `AGENT_IMAGE` | `ghcr.io/decisionbox-io/decisionbox-agent:latest` | Docker image for the agent container. For AWS/EKS deployments, use the ECR mirror: `<account-id>.dkr.ecr.us-east-1.amazonaws.com/decisionbox-agent:<tag>`. |
| `AGENT_NAMESPACE` | `default` | Kubernetes namespace for agent Jobs. |
| `AGENT_SERVICE_ACCOUNT` | `""` | Kubernetes service account for agent Jobs. Set to the agent SA with Workload Identity for GCP Secret Manager / BigQuery access. |
| `AGENT_CPU_REQUEST` | `250m` | CPU request for agent containers (K8s resource quantity). |
| `AGENT_CPU_LIMIT` | `2` | CPU limit for agent containers. |
| `AGENT_MEMORY_REQUEST` | `256Mi` | Memory request for agent containers. |
| `AGENT_MEMORY_LIMIT` | `1Gi` | Memory limit for agent containers. |
| `AGENT_JOB_TIMEOUT_HOURS` | `25` | Wall-clock budget for one agent run. Used as the K8s Job's `ActiveDeadlineSeconds` and the Docker runner's per-run wall-clock budget — hard kill at the cap in both — as well as the subprocess watcher timeout. The default is paired with the agent's 24h `DISCOVERY_MAX_DURATION` default so the in-agent cap fires first (with 1h headroom for the agent's 10-minute persistence tail + clock skew) and the agent fails gracefully rather than being killed mid-write. If you change `DISCOVERY_MAX_DURATION` you must keep this value at least 1h above it; a startup `WARN` log fires when they are inconsistent. A non-positive value is normalized back to the default, so the cap is always in effect. |
| `OPENSHIFT_ENABLED` | `false` | Set to `true` on OpenShift/OKD. Omits the fixed `runAsUser` / `runAsGroup` / `fsGroup` (`1000`) from the agent Job pod spec so the `restricted-v2` SCC assigns a UID/GID from the namespace's allocated range — pinning `1000` there is rejected as out-of-range and the pod never schedules (Test Connection / discovery fail with a 504). All other pod hardening (`runAsNonRoot`, drop `ALL` capabilities, read-only root filesystem, `RuntimeDefault` seccomp) is kept. Leave unset/`false` on vanilla Kubernetes — the fixed UID `1000` is retained. Unparseable values fall back to `false`. |

### Telemetry

Same variables as the agent — see the [Agent Telemetry](#telemetry) section above.

### Operational

| Variable | Default | Description |
|----------|---------|-------------|
| `SERVICE_NAME` | `decisionbox-api` | Service name in logs. |
| `ENV` | `dev` | Environment (`dev` or `prod`). |
| `LOG_LEVEL` | `info` | Log level: `debug`, `info`, `warn`, `error`. |
| `PLAYBOOK_REVISION_HISTORY_MAX` | `50` | How many entries a Playbook's [revision log](../concepts/domain-packs.md#revision-history) keeps. The log is trimmed oldest-first inside the same write that appends to it, so this bounds the pack document rather than scheduling a cleanup. Values `<= 0` fall back to the default. |

---

## Dashboard

The dashboard (`decisionbox-dashboard`) is a Next.js application that proxies API requests via middleware.

| Variable | Default | Description |
|----------|---------|-------------|
| `API_URL` | `http://localhost:8080` | Backend API URL. **Server-side only** — not exposed to the browser. In Docker: `http://api:8080`. In K8s: `http://decisionbox-api:8080`. |
| `PORT` | `3000` | Dashboard listen port. |
| `HOSTNAME` | `0.0.0.0` | Bind address. `0.0.0.0` = all interfaces. `127.0.0.1` = localhost only. |

**Important:** `API_URL` is a runtime variable read by Next.js middleware on each request. It is NOT baked at build time. This means a single Docker image works across all environments — just change the environment variable.

---

## Build metadata

Version metadata is stamped into the images at **build time** (not runtime) and surfaced by the API's [`GET /api/v1/system`](api.md#get-apiv1system) endpoint and the dashboard's **System** page.
These are Docker **build args** (`--build-arg` / `docker compose build` args), not environment variables.

| Build arg | Images | Default | Description |
|-----------|--------|---------|-------------|
| `VERSION` | API, Agent, Dashboard | `dev` | Release version. The Go binaries receive it via `-ldflags`; the dashboard maps it to `NEXT_PUBLIC_DASHBOARD_VERSION` (falling back to `package.json` when unset). |
| `COMMIT` | API, Agent | `unknown` | Git commit the binary was built from (`-ldflags`). |
| `BUILD_DATE` | API, Agent, Dashboard | `unknown` | RFC3339 build timestamp. |

A binary built with no `-ldflags` at all — e.g. a plain `go build` — reports the source-tree default (`0.4.0-dev`). Images built via the Dockerfiles always inject `-ldflags`, so an image built without the build args above reports the Dockerfile defaults (`VERSION=dev`, `COMMIT`/`BUILD_DATE=unknown`) rather than `0.4.0-dev`.

`make docker-build` computes these values from the git tag/commit via `.github/scripts/build-metadata.sh` and passes them to each image build, so a built image reports the version it was published as.
To stamp a build directly:

```bash
make docker-build                       # auto-detects version from git
# or pass explicit values:
VERSION=0.10.0 COMMIT=$(git rev-parse --short HEAD) BUILD_DATE=$(date -u +%Y-%m-%dT%H:%M:%SZ) \
  docker compose build
```

---

## Docker Compose

The `docker-compose.yml` includes all variables with documentation. Here's the minimal configuration:

```yaml
services:
  mongodb:
    image: mongo:7.0
    ports: ["27017:27017"]
    volumes: [mongodb_data:/data/db]

  api:
    build: { context: ., dockerfile: services/api/Dockerfile }
    ports: ["8080:8080"]
    environment:
      - MONGODB_URI=mongodb://mongodb:27017
      - MONGODB_DB=decisionbox
      - SECRET_PROVIDER=mongodb
      - SECRET_ENCRYPTION_KEY=${SECRET_ENCRYPTION_KEY:-}
      - RUNNER_MODE=subprocess
    depends_on:
      mongodb: { condition: service_healthy }

  dashboard:
    build: { context: ui/dashboard, dockerfile: Dockerfile }
    ports: ["3000:3000"]
    environment:
      - API_URL=http://api:8080
    depends_on: [api]

volumes:
  mongodb_data:
```

### Generating an Encryption Key

For the MongoDB secret provider, generate a 32-byte encryption key:

```bash
# Generate key
openssl rand -base64 32

# Set in docker-compose or .env file
export SECRET_ENCRYPTION_KEY=$(openssl rand -base64 32)
docker compose up -d
```

### File-Based Secrets (Kubernetes)

Environment variables support a `file://` prefix for Kubernetes secret mounts:

```yaml
# In K8s, mount secrets as files and reference them:
SECRET_ENCRYPTION_KEY=file:///var/run/secrets/encryption-key
```

This reads the file contents instead of using the env var value directly.

---

## Precedence

1. **Environment variables** — Highest priority. Override everything.
2. **Defaults in code** — Used when env var is not set.
3. **Project configuration** (MongoDB) — Per-project settings (warehouse, LLM) are stored in MongoDB and configured via the dashboard.

## Analysis Phase Compaction Tunables

Bounded analysis prompts via vector-ranked step selection + per-step
compact digest. Algorithm parameters live in code, not env vars —
edit and redeploy to change. See
[agent-analysis-compaction.md](../architecture/agent-analysis-compaction.md)
for the full design.

| Constant                                                              | Default     | What it controls                                                                                                  |
|-----------------------------------------------------------------------|-------------|-------------------------------------------------------------------------------------------------------------------|
| `models.CompactInlineThreshold`                                       | `20`        | Row-count cap below which the digest stores every row verbatim (`AllRows`). Above the cap, only head + tail.      |
| `models.TopValueCardinality`                                          | `20`        | Distinct-value cap above which a string column emits no `Top` list — guards against PII (user IDs / free text).   |
| `models.HeadTailRowCount`                                             | `5`         | Rows in `HeadRows` and `TailRows` (the boundary samples for results above the inline threshold).                  |
| `discovery.AnalysisAreaTopK`                                          | `24`        | Maximum vector hits per area before exact-match boost + budget trim.                                              |
| `discovery.AnalysisAreaMinScore`                                      | `0.30`      | Cosine-similarity floor; vector hits below it are dropped (recorded as `below_min_score` in telemetry).           |
| `discovery.ExactMatchFloor`                                           | `0.55`      | Score assigned to steps promoted via the keyword exact-match boost — set above the min-score floor.               |
| `discovery.AnalysisQueryResultsBudgetTokens`                          | `200_000`   | Ceiling on the rendered `{{QUERY_RESULTS}}` block, in tokens. At run time this is further capped to `context_window − output − reserved − margin`, so an area's input can never grow past what the model window holds once the output is reserved. Picker drops lowest-scored steps until under the effective budget. |

When to tune:

- **`CompactInlineThreshold`** — Lower (10) if your domain produces
  many 20-50 row aggregates and the head+tail summary loses too much
  detail.
- **`AnalysisAreaTopK`** — Lower if you regularly hit budget trimming;
  higher if the picker is clearly missing relevant steps.
- **`AnalysisAreaMinScore`** — Lower (0.20) for highly-multilingual runs
  where cosine similarity is naturally smaller across languages.
- **`AnalysisQueryResultsBudgetTokens`** — Lower if the surrounding
  prompt grows; raise only on models with substantially-larger context
  windows. It is already auto-capped at run time to the model's window
  minus the reserved output, so on small-window models you rarely need
  to touch it.

### Budgeting output against the model window

The analysis and recommendation phases size their requested `max_tokens`
against the model's context window so `input + output` never overflows it
(the cause of hard "maximum context length" 400s on ~200K-context models).
The window is resolved without depending on the shipped catalog, so it
works for arbitrary customer models: **operator override → self-calibration
→ live auto-detection → catalog → default**.

- **Operator override** — set `max_input_tokens` (and, if the model's
  output cap differs from the default, `max_output_tokens`) in the
  project's LLM config. Highest priority; use it for any model DecisionBox
  cannot detect.
- **Live auto-detection** — LiteLLM (`GET /model/info`), Ollama
  (`GET /api/show` `context_length`), and OpenAI-compatible gateways that
  expose `max_model_len` report their real window; the dashboard prefills
  the two override fields from it on model selection.
- **Self-calibration** — if a request still overflows, the model's error
  states its true window; the agent recomputes a fitting `max_tokens`,
  retries once, and records the window (`llm_model_windows` collection) so
  later runs budget correctly up front.

## Next Steps

- [CLI Reference](cli.md) — Agent command-line flags
- [API Reference](api.md) — REST endpoints
- [Docker Deployment](../deployment/docker.md) — Full deployment guide
