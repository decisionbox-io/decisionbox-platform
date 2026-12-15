# Customizing Prompts

> In the dashboard this is the project's **Playbook** page. A project's prompts come from its domain pack, which the dashboard calls a Playbook.

Every prompt in DecisionBox can be customized per-project. This lets you fine-tune how the AI reasons about your specific data without modifying the domain pack.

## How It Works

When a project is created, the domain pack's default prompts are **copied** into the project. These copies are independent — editing them only affects that project. The domain pack defaults are not changed.

**Important:** Updating the `.md` files in the domain pack on disk does NOT update existing projects. It only affects newly created projects. To update an existing project's prompts, edit them via the dashboard or the API.

## Platform-Enforced Claim Discipline Rules

In addition to the pack-supplied and project-supplied prompts above, DecisionBox appends a set of **platform-enforced claim-discipline rules** to every writer and verifier prompt at runtime. These rules are NOT part of any pack file and cannot be edited away through the dashboard or the API — they are applied in code (`services/agent/internal/discipline/rules.go`) immediately before the prompt is sent to the LLM.

The rules cover:

- **Scope-binding superlatives** — every "highest" / "lowest" / "all-time" claim must name the exact data window it was derived from.
- **No claim beyond the query window** — if your widest query covers 11 weeks, you may not speak of "last year" or "ever".
- **Re-ranking from raw rows** — when writing a top-N claim, the LLM must walk the actual result rows, not its earlier prose summaries.
- **Addressing counter-evidence** — silent dismissal of contradicting rows as "outlier" or "holiday" is forbidden.
- **Cross-field self-consistency** — `description`, `indicators`, `metrics`, and `name` must agree on quantifier and window.
- **Citing the evidence for every number** — in an insight, every quantitative figure must trace to a row in `source_steps`. In a recommendation it must trace to a field of the insight it cites: the recommendation prompt carries the insights, not the exploration steps behind them, so there is no step row to point at there.
- **Partial-period hygiene** — partial periods may not enter a ranking unless normalized.
- **Non-dramatic prose** — describe findings via numbers; encode importance in the structured `severity` field, not in prose adjectives.
- **Structured Markdown descriptions** — the `description` is authored as a small GitHub-Flavored Markdown subset (a bold one-line takeaway, short paragraphs, emphasis, lists, small sub-headings, simple tables) so it reads as organized content. The agent stores the Markdown in `description_md` and a plain-text reduction in `description`; custom analysis areas inherit this rule automatically.

The verifier prompt additionally carries V1–V4 rules that test the headline claim against the warehouse (not just the affected count).

**Implications when customizing prompts:**

- The prompt you see in the dashboard editor is NOT the full prompt the LLM receives. The platform appends the discipline rules below your content before sending.
- These rules apply across **all output languages**. The rules themselves explicitly tell the LLM to apply the constraints to whatever language the project is configured to emit insights in — the English examples in the rule text are illustrations of the principle, not the principle itself.
- You do not need to (and should not) re-implement these rules in your pack prompts. Editing your `base_context.md` to add "no dramatic words" is redundant; the platform already enforces it.
- If you want to inspect or update the canonical rule text, the source of truth is `services/agent/internal/discipline/rules.go` in the platform repository.

## Editing Prompts via Dashboard

Go to your project's **Prompts** page (left sidebar → Prompts). You'll see tabs:

| Tab | Prompt | Purpose |
|-----|--------|---------|
| **Base Context** | `base_context.md` | Profile + previous context. Prepended to ALL prompts. |
| **Exploration** | `exploration.md` | System prompt for autonomous data exploration. |
| **Recommendations** | `recommendations.md` | How to generate recommendations from insights. |
| **Churn Risks** | `analysis_churn.md` | How to analyze churn patterns (area-specific). |
| **Engagement** | `analysis_engagement.md` | How to analyze engagement patterns. |
| *...per area* | `analysis_{area}.md` | One tab per analysis area. |

Each tab has a markdown editor with syntax highlighting. Edit, then click **Save All**.

## Editing Prompts via API

```bash
# Get current prompts
curl http://localhost:8080/api/v1/projects/{id}/prompts

# Update a specific prompt
curl -X PUT http://localhost:8080/api/v1/projects/{id}/prompts \
  -H "Content-Type: application/json" \
  -d '{
    "base_context": "## Project Profile\n\n{{PROFILE}}\n\nCustom instructions here...",
    "analysis_areas": {
      "churn": {
        "prompt": "# Updated Churn Analysis\n\n..."
      }
    }
  }'
```

`PUT` replaces the project prompt object — include every prompt field and the full `analysis_areas` map you want to keep. To clear a single override and fall back to the domain pack default, send the request without that field set.

## Adding Custom Analysis Areas

You can add analysis areas that don't exist in the domain pack.

### Via Dashboard

1. Go to **Prompts** page
2. Click **Add Custom Area**
3. Fill in:
   - **Area ID**: Lowercase, no spaces (e.g., `social_features`)
   - **Display Name**: Human-readable (e.g., `Social Features`)
   - **Description**: What this area analyzes
   - **Keywords**: Comma-separated search terms (used to filter exploration results)
4. Write the analysis prompt. Use `{{QUERY_RESULTS}}` to receive exploration data.
5. Save

### Via API

```bash
curl -X PUT http://localhost:8080/api/v1/projects/{id}/prompts \
  -H "Content-Type: application/json" \
  -d '{
    "analysis_areas": {
      "social_features": {
        "name": "Social Features",
        "description": "Analyze social interaction patterns",
        "keywords": ["friend", "guild", "clan", "social", "invite", "share"],
        "prompt": "# Social Features Analysis\n\nAnalyze social feature usage patterns...\n\n## Query Results\n\n{{QUERY_RESULTS}}",
        "is_custom": true,
        "enabled": true,
        "priority": 10
      }
    }
  }'
```

Custom areas are merged with domain pack areas at runtime, and the dashboard's **Run discovery → Select areas** list offers them alongside the pack's own.

## Weighting an Area's Risk

Not every analysis area matters equally. Each area on the **Prompts** page carries two more controls, beside its name and keywords:

- **Risk categories** — what kind of risk a finding here is. The options are the risk categories your domain pack declared, with the weight each contributes, plus three the platform owns and offers to every pack: `compliance`, `security` and `data_quality`. Selecting one or more does two things: the area's severity weight becomes the **largest** of their weights, and every insight the area produces carries them as business-risk flags, shown beside its severity band.
- **Severity weight override** — the weight for this area alone, overriding its categories'. In `(0, 3]`.

Prefer the categories. A weight attaches to a *category*, so a statement like "compliance matters three times as much to us" reaches every area mapped to it — including the one a pack update adds next month, which an area-by-area override would leave untouched.

```bash
curl -X PUT http://localhost:8080/api/v1/projects/{id}/prompts \
  -H "Content-Type: application/json" \
  -d '{
    "analysis_areas": {
      "churn": {
        "risk_categories": ["player_churn", "data_quality"],
        "severity_weight": 1.5
      }
    }
  }'
```

Severity is `magnitude × weight`, clamped at 1.00, so a weight of 3.0 lifts a *low*-magnitude finding (0.25 → 0.75) above a *medium*-magnitude one in an unweighted area (0.60). Opening a severity label states the weight in words. **Show the calculation**, on the insight or recommendation page, names which category set it, or that an area override did — including an override that deliberately sets `1×`, which the summary leaves unsaid because an unweighted finding has nothing to report.

Both are about the weight the run that scored the finding was **pinned** with, not the weight the project carries today. A stored score keeps its own, so a finding scored before a change still reports the older number.

Two things a weight change deliberately does **not** do: it does not re-score anything already stored — a stored severity is a fact about the run that produced it — and it does not mark unchanged findings as trends, because the cross-run comparison reads the weight-free magnitude. A run already in progress keeps the weights it started with, including across a resume.

See [Risk taxonomy and severity weights](../reference/data-models.md#risk-taxonomy-and-severity-weights) for the full contract, and [Creating Domain Packs](creating-domain-packs.md) for declaring a taxonomy of your own.

## Enabling/Disabling Areas

You can disable analysis areas without deleting them:

```bash
curl -X PUT http://localhost:8080/api/v1/projects/{id}/prompts \
  -H "Content-Type: application/json" \
  -d '{
    "analysis_areas": {
      "monetization": {"enabled": false}
    }
  }'
```

Disabled areas are skipped during discovery runs but preserved in the project config.
They are not offered in **Run discovery → Select areas**, and a run that asks for nothing but disabled areas is refused with `400` rather than started (see [`POST /projects/{id}/discover`](../reference/api.md#post-apiv1projectsiddiscover)).

## Template Variables

When writing prompts, you can use template variables that the agent replaces at runtime. See [Prompt Variables Reference](../reference/prompt-variables.md) for the complete list.

The most commonly used:

| Variable | Available In | Description |
|----------|-------------|-------------|
| `{{PROFILE}}` | base_context.md | Project profile as JSON |
| `{{PREVIOUS_CONTEXT}}` | base_context.md | Previous insights + feedback |
| `{{QUERY_RESULTS}}` | analysis_*.md | Exploration data for this area |
| `{{DATASET}}` | exploration.md, analysis_*.md | Dataset names |
| `{{DIALECT}}` | any prompt | Warehouse SQL dialect name (e.g. `"BigQuery Standard SQL"`, `"Microsoft SQL Server T-SQL …"`) returned by the connected provider |
| `{{REF:tablename}}` | any prompt | Dialect-correct fully-qualified table reference (`` `ds`.`tablename` `` on BigQuery, `[ds].[tablename]` on SQL Server, `"ds"."tablename"` on PostgreSQL/Redshift/Snowflake). Use this for every SQL table reference in example queries; the orchestrator renders it with the connected warehouse's native quoting. |
| `{{INSIGHTS_DATA}}` | recommendations.md | The eligible insights as JSON, trimmed to the fields the recommender reasons over (each with its `id`, for linking) — see [Prompt Variables Reference](../reference/prompt-variables.md#insights_data) |

## Tips for Better Prompts

### Exploration Prompt
- Be clear about what data to explore first
- Mention specific table/column name patterns if you know them
- Include examples of good queries for your data

### Analysis Prompts
- Specify the exact JSON output format
- Include `source_steps` instruction — the AI should cite which queries support each insight
- Set minimum thresholds (e.g., "only report patterns affecting 50+ users")
- List specific metrics to calculate

### Recommendations Prompt
- Include `related_insight_ids` instruction (copy IDs from input data)
- Require numbered action steps
- Specify priority scale (P1 = critical through P5 = optional)
- Ask for quantified expected impact

### Base Context
- Keep it concise — this is prepended to every prompt
- Always include `{{PROFILE}}` and `{{PREVIOUS_CONTEXT}}`
- Add project-specific rules ("Our definition of churn is 14 days inactive")

## Next Steps

- [Prompt Variables Reference](../reference/prompt-variables.md) — All template variables
- [Creating Domain Packs](creating-domain-packs.md) — Write prompts for a new domain
- [Project Profiles](project-profiles.md) — Improve insight quality with context
