---
title: Insight validation
sidebar_label: Insight validation
description: How the LLM-native verifier + refuter validates discovered insights and recommendations against warehouse data.
---

# Insight validation

DecisionBox validates every insight and recommendation it generates by running two LLM agents — a **verifier** (defender frame) and a **refuter** (skeptic frame) — against row-level evidence from the warehouse. Each agent inspects the document's claims, gathers data via three tools (`lookup_schema`, `query_warehouse`, `read_step_rows`), and emits a structured verdict. The two verdicts are mechanically combined into one of seven terminal statuses that the dashboard renders alongside the writer's number.

This document describes the architecture; the per-knob reference is in [Configuration](../reference/configuration.md#validation), and the agent prompts live in `services/agent/internal/validation/verifier/prompts/`.

## What validation is for

The discovery agent writes claims it can't always justify. Two failure modes drive this:

1. **Superlatives.** "Massachusetts has the most extreme MAPD-driven access barrier." The writer chose Massachusetts; nothing downstream verifies that Maine, Michigan, or any other state isn't worse.
2. **Quantitative drift.** "Mounjaro-dominant prescribers write 47% less insulin." The writer computed a number; the description carries it; the published claim may be a rounding away from the actual data.

The validator's job is to attach **row-level evidence** to every load-bearing claim — every quantitative figure, every superlative, every comparison — and to flag any that don't hold up.

## Pipeline placement

Validation runs in two phases of the discovery lifecycle, both inside `services/agent/internal/discovery/orchestrator.go`:

- **Phase 4.5 — insight validation.** After each analysis area produces insights, the verifier + refuter pair runs on every insight, in `affected_count` descending order. The run-level cap (`VALIDATION_MAX_INSIGHTS_PER_RUN`, default 30) stops validation past the threshold; surplus insights get `combined = "skipped_budget_cap"`.
- **Phase 5.5 — recommendation validation.** After Phase 5 generates recommendations, the verifier + refuter pair runs on every kept recommendation against the token-budgeted union of source steps from its related insights.

Phase 5 also gains a **pre-generation filter**: insights whose `combined` verdict is in the project's **recommendation-eligibility set** are forwarded to the recommendation prompt. That set is configurable per-project (`recommendation_verdicts`, Settings → Advanced — see [Per-project toggle](#per-project-toggle--on-demand-manual-validation)) and defaults to `{supported, confirmed}`, so an unset/legacy project reproduces the historical filter exactly. The filter is **fail-open** regardless of the configured set: insights with `combined == "validation_disabled"` (and legacy docs whose `Validation` field is missing entirely) are always forwarded, on the principle that the recommendation phase should not penalise documents for an absent validator. When the resulting set is empty, recommendation generation is skipped and a `RecommendationStep{Status: "skipped_no_eligible_insights"}` is persisted for observability.

**Citation recovery (#347).** A recommendation must cite ≥1 eligible insight via `related_insight_ids`, but small/open models routinely omit or slug-ify that field — which previously caused every such rec to be *dropped*, zeroing the run's recommendations even though the content was good. Citations are now **recovered, not dropped**, in layers that are all inert for a model that cites correctly (big models are byte-identical): (1) the per-item structured-output schema marks `related_insight_ids` required (advisory); (2) `generateRecommendations` runs one bounded **citation self-heal** re-prompt (`RECOMMENDATION_CITATION_MAX_RETRIES`, default 1) when the parsed batch cites nothing eligible, listing the eligible UUIDs to copy; (3) `recoverRelatedInsightIDs` **salvages** the valid ids on each rec (dropping only the bogus ones) and **fail-open backfills** a rec left with zero valid citations to the eligible insight set. `validateRelatedInsightIDs` then runs as a defense-in-depth guard (it finds every rec already valid). Recovery counts are stamped on `RecommendationStep` (`recommendations_citations_salvaged` / `_backfilled`, `recommendation_citation_retries`).

```
Phase 3   exploration              ────► explorationResult.Steps (in-memory)
Phase 4   analysis (per area)
            generate insights[]
   ┌───────────────────────────────────────────────────┐
   │ Phase 4.5  validate INSIGHTS                      │
   │   for each insight (desc by affected_count):      │
   │     verifier.Verify(bundle)                       │
   │     verifier.Refute(bundle)  (if enabled)         │
   │     insight.Validation = Combine(v, r)            │
   └───────────────────────────────────────────────────┘
Phase 5   recommendations
            recommenderInput = filter(allInsights, project.recommendation_verdicts)  // default {supported, confirmed}
            recs            = generateRecommendations(recommenderInput)  // + citation self-heal re-prompt
            recs            = recoverRelatedInsightIDs(recs, eligibleSet) // salvage bad ids + fail-open backfill
            recs            = validateRelatedInsightIDs(recs, eligibleSet)// defense-in-depth guard (now a no-op)
   ┌───────────────────────────────────────────────────┐
   │ Phase 5.5  validate RECOMMENDATIONS               │
   │   for each rec:                                   │
   │     bundle = union of related insights' steps     │
   │     verifier.Verify(bundle)                       │
   │     verifier.Refute(bundle)  (if enabled)         │
   │     rec.Validation = Combine(v, r)                │
   └───────────────────────────────────────────────────┘
Phase 6+  persistence, embed/index (unchanged)
```

## The bundle

Both agents consume a read-only `verifier.Bundle` assembled at the start of each per-doc run:

- `Doc` — the insight or recommendation's headline, description, severity, affected count, source step IDs, language.
- `SourceSteps[]` — for each cited exploration step: the SQL, row schema, sample rows (capped at `VALIDATION_BUNDLE_SAMPLE_ROWS`, default 50), per-cell character cap (`VALIDATION_BUNDLE_CELL_CHAR_CAP`, default 200), and a `truncated` flag.
- `Warehouse` — dialect (BigQuery / Snowflake / Postgres / Redshift / MSSQL / Databricks), dataset, and the run-wide filter clause (if any) the verifier MUST include in every `query_warehouse` SQL.
- `Discovery` — project / run / domain / language.
- `SourceStepsTruncated` + `SourceStepsOmitted` — set when a recommendation's source-step union exceeded the token budget (`VALIDATION_REC_STEPS_TOKEN_BUDGET`, default 12 000).
- `PriorClaims` — the verifier's enumerated claim set, copied verbatim into the refuter's bundle so both agents attack the same surface.

The bundle is built in-memory from `explorationResult.Steps` (the live slice the orchestrator already holds); no Mongo round-trip is required. The replay CLI (`services/agent/cmd/validation-replay/`) builds the same bundle from the persisted `discovery_exploration_steps` collection — useful for replay-testing a discovery without re-running the agent. The replay CLI uses a direct `warehouse.GetTableSchemaInDataset` shim for `lookup_schema` instead of the production `ai.SchemaProvider` (Qdrant-backed retrieval + ranking); bundle correctness and validator behaviour are identical because the finaliser doesn't depend on schema-ranking layer. It judges with the project's own **verifier and refuter layers** — resolved through `llmlayer` exactly as a run resolves them, so a project running its two halves on different models is replayed on both, provided every half it will actually build uses a provider the CLI registers (`bedrock`, `claude`, `litellm`, `openai`, `vertex-ai`). A half on `ollama` or `azure-foundry` fails with an unknown-provider error before any verdict — but only if `--mode` and `VALIDATION_REFUTER_ENABLED` select it, so a Bedrock verifier replays fine under `--mode=verify` beside an Ollama refuter — whose credentials it resolves as the agent does, through the shared per-layer credential chain (`llmlayer.CredentialChain`) — note that a named provider entry's secret key is `llm-credentials-<hex-encoded id>` and not the raw id, the reserved blurb entry uses `blurb-llm-credentials` and falls back to the default chain, and only an entry naming a sanctioned env var has an environment fallback at all, and it exits non-zero when every LLM call failed, rather than reporting a set of `unverifiable` verdicts as a result. Its `--out` report names each half's resolved provider entry, model, endpoint and budget under `verifier_layer` / `refuter_layer`. Two keys there are worth knowing: **`configured_output_bound_by`** says which constraint set the ceiling at startup, and **`output_cap_source`** where the model's cap came from. Neither says what cut off a *particular* verdict — the forced final floors on the reserve once the envelope is spent, and the adaptive retry can lower a budget mid-call — so for one truncated verdict read its own `overall_reason`, which names the limit that applied to that call.

## The four tools

Each agent loops up to N rounds (`VALIDATION_VERIFIER_MAX_ROUNDS`, default 8; refuter default 6), emitting EXACTLY ONE JSON envelope per turn:

| Envelope | Body | What it does |
|---|---|---|
| `{"lookup_schema": ["dataset.table", …]}` | Array of qualified table references | Fetches column metadata via the schema provider. |
| `{"query_warehouse": "SELECT …"}` | Bare SQL string | Runs a read-only SQL via the same self-healing executor exploration uses. |
| `{"read_step_rows": {"step_id": N, "offset": K, "limit": L}}` | Paginated step snapshot | Returns rows from the in-memory exploration step. Out-of-range offsets return `truncated: true` so the agent can mark the dependent claim `unverifiable`. |
| `{"submit_verdict": {…}}` | Full structured verdict | Terminal output. |

Extra top-level keys (e.g. `{"notes": "…", "query_warehouse": "…"}`) are parse errors — the agent gets the error in `recent_tool_errors` and retries.

## The verdict

```jsonc
{
  "submit_verdict": {
    "doc_id": "...",
    "doc_kind": "insight",
    "mode": "verifier",
    "claims_considered": ["headline", "claim 2", "claim 3"],
    "claim_verdicts": [
      {
        "claim_text": "headline",
        "claim_kind": "headline",
        "is_headline": true,
        "status": "supported",
        "reasoning": "...",
        "evidence": {
          "kind": "step_row",
          "step_id": 25,
          "row": {"prescribers": 4688},
          "additional_rows": 0
        }
      }
    ],
    "overall": "supported",
    "overall_reason": "..."
  }
}
```

Every load-bearing claim gets a per-claim verdict. The headline lives at `claims_considered[0]` and is the verdict carrying `is_headline: true`. The `evidence.kind` must be `step_row`, `warehouse_query`, or `none` (the last is only valid for `status: "unverifiable"`); every non-unverifiable claim MUST attach an `evidence.row`.

## Coverage finaliser

After the agent submits, the verifier package's `finalise()` runs deterministic checks. Any failure rewrites `Overall` (typically to `partial`):

| Step | Check |
|---|---|
| 0 | No duplicate `claims_considered` entries; no duplicate `claim_verdicts.claim_text` (catches the "all empty strings" failure mode). |
| 1 | `claims_considered` is non-empty (else `unverifiable`). |
| 2 | Exactly one `claim_verdicts[i].is_headline: true`; that entry's `claim_text` matches `claims_considered[0]` verbatim. |
| 3 | The set of `claim_verdicts.claim_text` equals the set of `claims_considered`. |
| 4 | Every claim with status in `{confirmed, supported, rejected}` has `evidence.kind != ""` AND `evidence.row != nil`. |
| 4.5 | Every per-claim `status` is a known value (catches typos like `"spported"`). |
| 5 | If the headline claim is `unverifiable`, overall is `unverifiable`. If every claim is `unverifiable`, overall is `unverifiable`. If any claim is `unverifiable`, overall downgrades to `partial`. |
| 6 | If the model omitted top-level `Overall`, derive it conservatively from per-claim verdicts (any rejected → rejected; all confirmed and no supported → confirmed; any supported/confirmed → supported; else unverifiable). |

These checks are what mechanically distinguish "the model claimed coverage" from "the model actually achieved structurally-valid coverage." Each fires routinely against real LLM output.

## Refuter discipline

The refuter is adversarial: its job is to find row-level evidence that contradicts the verifier's claims. Without enforcement, the model short-circuits with "I tried and could not refute" verdicts that never actually inspected any data. Two deterministic gates prevent this:

1. **In-loop**: every refuter `submit_verdict` on a normal round is rejected if `queries_issued + step_reads_used == 0`. The rejection is appended to `recent_tool_errors`; the model must call a tool and retry. `lookup_schema` does NOT count as evidence-gathering — only `query_warehouse` and `read_step_rows` do.
2. **Forced final**: when the loop runs out of rounds, the forced-final verdict is accepted but the `Overall` is downgraded to `partial` with reason `refuter discipline: zero tool calls before forced final`.

## Combine() — the status matrix

After verifier and refuter finalise, `valmodels.Combine(v, r, refuterDisabled)` merges them into one of seven combined statuses. An eighth, `skipped_duplicate`, is normally stamped outside `Combine()` but can still be handed to it — see the note under the table:

| Combined | Meaning |
|---|---|
| `confirmed` | Verifier produced exact-match row evidence; refuter could not refute. |
| `supported` | Verifier produced consistent row evidence; refuter could not refute (or refuter intentionally off). |
| `rejected` | Verifier OR refuter produced row evidence contradicting the headline. |
| `partial` | Verifier covered some claims but not all OR verifier supported but refuter incomplete OR a coverage check failed. |
| `unverifiable` | No row evidence available for the headline (binary columns, beyond-snapshot, no tool succeeded). |
| `validation_disabled` | Validator not constructed (no LLM client at run start). |
| `skipped_budget_cap` | Run-level cap reached before this doc was reached. |

An eighth status, `skipped_duplicate`, is **stamped directly on the document** by the consolidation phase when it restates another finding of the same run: that document never enters the agent, so there are no two verdicts to merge and `Combine()` is not called on that path. It is not unreachable, though. `IsKnown()` accepts `skipped_duplicate`, so it survives the finaliser's **enum** check — the step that rewrites an `Overall` that is empty or unrecognised — and a model emitting it as its own top-level verdict can therefore have it preserved and handed to `Combine()`. Surviving that check is not surviving all of them: the coverage rules still rewrite it to `unverifiable` if the headline claim is unverifiable, and a forced-final refuter with no evidence calls is still downgraded to `partial`. It reaches `Combine()` when the verdict passes coverage and the discipline rule does not fire. Both sides fall through to the conservative branches there — as a refuter verdict it counts as "did not reach a verdict", and as a verifier verdict it combines to `unverifiable` *unless* a rejection takes precedence, since either side's `rejected` short-circuits before the verifier fallback is reached. The truth table covers all 8×8×2 = 128 cells rather than assuming the path away.

`refuterDisabled` distinguishes "refuter intentionally not run" (no penalty — `supported` stays `supported`) from "refuter expected but missing" (treated as evidence gap — `supported` downgrades to `partial`). When `VALIDATION_REFUTER_ENABLED=false`, every doc carries `RefuterDisabled: true` so the dashboard renders a "refuter off" pill instead of a misleading "incomplete refutation" badge.

The full 8×8×2 = 128-cell truth table is exhaustively tested in `libs/go-common/models/validation/verdict_test.go`.

## Wire-type ownership

Verdict types live in `libs/go-common/models/validation/` so the agent (writes) and the API (reads) share one definition:

- `StructuredVerdict`, `ClaimVerdict`, `ClaimEvidence` — what each agent emits.
- `Status`, `DocKind`, `AgentMode` — taxonomy.
- `InsightValidation` — the doc-attached summary (legacy `Status`/`VerifiedCount` fields + the new `Verifier`/`Refuter`/`Combined`/`RefuterDisabled` fields).
- `Combine()` — the 7-status matrix.

The agent + API model packages alias the local `InsightValidation` to the shared type. The standalone `StandaloneInsight` / `StandaloneRecommendation` in `libs/go-common/models/` carry the same pointer.

## Dashboard rendering

The dashboard surfaces the verdict in two kinds of place — the detail panels (full breakdown) and the list surfaces (inline badge):

1. **Insight detail page** — sticky right sidebar shows a compact `<ValidationPanel />` with the combined verdict badge, a decision-friendly tagline (e.g. "Evidence disagrees with at least one headline claim."), an optional "refuter was disabled" note, and a "Show breakdown" button.
2. **Recommendation detail page** — same compact panel, same sidebar position.
3. **Discovery overview** — "Validation" accordion in the technical-details section renders one `<ValidationLogRow />` per validated insight: analysis area, verdict badge, one-line reason, "Show breakdown" button.
4. **Insight lists** — a compact `<InsightValidationBadge />` column/badge on every list surface: the Insights tab (client-side table and semantic-search results), the discovery run's insights table, and search results (`<ResultCard />`, including cross-project search). It resolves the canonical `combined` status (legacy `status` as a fallback) and shows a neutral "Unverified" badge when validation never ran, so the column reads consistently across rows. The Insights tab can also sort and filter by validation status.

Clicking **Show breakdown** opens the shared `<ValidationBreakdownDrawer />`. The drawer stacks two cards — verifier above refuter — each showing:

- The agent's overall verdict (`confirmed` / `supported` / `partial` / `rejected` / `unverifiable`) and overall reason.
- A one-line stats readout: tokens in/out, duration, SQL queries issued, step rows read.
- The per-claim breakdown. The headline claim is **pinned first** regardless of input order; remaining claims preserve narrative order. Each claim shows its status badge, claim text, agent reasoning, and an evidence cell.

The evidence cell handles three kinds:

- `step_row` — renders the cited step number, a key-value table of the row, and a "(+N more rows not shown)" note when the agent saw additional rows beyond the one it picked.
- `warehouse_query` — renders the SQL the refuter ran plus the result row.
- `none` — explicit "No evidence attached." line so the reader knows the agent declined to back the claim with a citation.

All UI lives under `ui/dashboard/src/components/validation/`. A single router, `<ValidationPanel />`, dispatches between the new verdict shape and the legacy verdict shape `<LegacyValidationCard />` using a tiny `validationShape.ts` predicate. When legacy docs are retired, the legacy card and the predicate can be deleted in one commit — the router collapses to `return <NewValidationPanel ... />`, and no page-level call site changes.

Decision-maker status copy (label + tagline + tone) lives in `statusMeta.ts` — single source of truth so changing how we describe `unverifiable` is a one-file edit.

## Per-project toggle + on-demand manual validation

Validation can be turned off per-project (`Project.ValidationEnabled`, default-on for legacy projects) and re-run on-demand against a single insight or recommendation. The toggle lives in **Settings → Advanced → Validation**; the on-demand path lives in the existing detail-page sidebar.

**Toggle path.** When `validation_enabled=false`, the discovery orchestrator never constructs the verifier agent for that run — every insight and recommendation is stamped `combined: validation_disabled` plus `status: "validation_disabled"` (the legacy field is backfilled so older list-rendering paths stay consistent). No LLM tokens are burned for validation.

**Recommendation-eligibility verdicts.** A separate per-project setting (`Project.RecommendationVerdicts`, Settings → Advanced → *Recommendation eligibility*) controls which validation verdicts qualify an insight for the Phase 5 recommender (see [Pipeline placement](#pipeline-placement)). It is a subset of the five user-facing per-claim verdicts (`confirmed`, `supported`, `partial`, `unverifiable`, `rejected`); unset/empty resolves to the default `{confirmed, supported}`, so legacy projects are byte-identical. Both services resolve it via `EffectiveRecommendationVerdicts()` (agent + API `models.Project`, kept in sync), which sanitises the stored strings through `validation.ParseStatuses` and falls back to `validation.DefaultRecommendationVerdicts()`. Typical use: include `partial`/`unverifiable` when the warehouse can't self-verify a claim (e.g. the verifier's temp-table queries are denied) but the analysis is trusted. The two fail-open states above (`validation_disabled` / missing `Validation`) remain eligible regardless of this setting.

**Manual path.** Click *Run validation* on the empty-state card. The dashboard issues `POST /api/v1/discoveries/{did}/insights/{iid}/validate` (or the recommendation twin); the API enqueues a `ValidationJob` row; an in-API worker polls the queue, claims the row, and spawns `agent --mode=validate-doc --job-id <jid>` via the same `runner.Runner` abstraction that drives discovery + schema-indexing. The agent loads the job + discovery + cited source-steps, runs single-doc Phase 4.5 / 5.5 via `discovery.ValidateSingleDoc`, writes the verdict back to the embedded array via a positional array-filter update (so concurrent discovery saves can't clobber sibling docs), and marks the job `completed`. A 60-second heartbeat goroutine writes `heartbeat_at` so the API-side stale-recovery sweep doesn't requeue an in-flight job.

**Queue invariants.**
- `validation_jobs` has a **partial unique index on `(discovery_id, doc_kind, doc_id)` where `status in {pending, running}`** — at most one active job per doc. Handler-side 409 is racy under concurrent clicks; the index is the durable defence.
- TTL is a **partial TTL on `completed_at`** scoped to terminal statuses only. A plain TTL would expire still-queued / in-flight rows that haven't reached `completed_at` yet.
- Stale recovery uses `heartbeat_at`, not `started_at`. The default threshold is **5 minutes**; the agent writes a heartbeat every 60 seconds plus on every step change, leaving comfortable margin without false-positives. Requeued jobs bump `attempt`; over the budget (default 3), the row is marked `failed` with a clear "exceeded retry budget" error so a permanently broken job doesn't loop forever.
- Every state-change write filters on `(id, attempt, status=running)` so a stale-recovered job's orphan agent silently no-ops instead of smearing progress across requeued rows.

**Cancellation.**
- Subprocess runner: `exec.CommandContext` delivers SIGTERM on ctx cancel; the verifier checks `ctx.Err()` between LLM rounds, so cancel is honoured within one round (~5-10s).
- K8s runner: on ctx cancel the runner issues `Jobs.Delete(name, foregroundPropagation)` BEFORE returning. The earlier schema-index `return ctx.Err()` shortcut silently leaked Jobs — the validate-doc runner's regression test pins the fixed behaviour.

**Dashboard routing.** The detail-page sidebar uses a single `<ValidationRouter />` whose decision tree distinguishes "validated by an agent" from "stamped during a disabled run":

```
isLegacy        -> <LegacyValidationCard />
isValidated     -> <NewValidationPanel />
inFlightJob     -> <ValidationJobProgressCard />
else            -> <NoValidationCard validationEnabled={...} />
```

`isValidated` requires `combined not in {validation_disabled, skipped_budget_cap}` **OR** `verifier`/`refuter` detail present. A doc stamped during a disabled run remains re-runnable after the toggle flips — without this rule the Run button stays hidden forever for those docs.

The router owns 2-second polling. On any terminal status (including `failed` / `cancelled`) it triggers a discovery refetch — the agent may have written the verdict back even when the process ultimately failed (e.g. heartbeat goroutine panicked after the main work succeeded).

## What's deliberately out of scope

- **Parallel doc-level validation.** Today the loop is sequential; there is no `VALIDATION_CONCURRENCY` runtime setting until `go test -race` proves the verifier package's shared paths are safe.
- **Live row-cap on `ExplorationStep.QueryResult`**. Not implemented in the current OSS build. The verifier reads from the in-memory step snapshot; persistence is downstream.
- **Stricter executor-side filter check**. Not implemented in the current OSS build. `queryexec.verifyFilter` checks for the filter field NAME in the SQL, not predicate position.
- **`headline_claim` writer-side field**. Deferred unless coverage telemetry warrants it.
- **Migration of legacy `InsightValidation` shape**. Additive — no script needed; legacy fields stay populated on pre-existing documents.

## See also

- [Discovery lifecycle](../concepts/discovery-lifecycle.md) — where Phase 4.5 and Phase 5.5 sit in the run.
- [Configuration → Validation](../reference/configuration.md#validation) — every env var documented.
