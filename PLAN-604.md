# Plan — #604: a connection and its credentials cannot be saved until a model is chosen on another tab

## 1. The problem, restated

Project settings shows the LLM configuration on two tabs, **LLM Providers** and **Models**, each with a button reading *Save LLM configuration*. Both call the same `useLLMConfig.save()`, which sends one `PUT /api/v1/projects/{id}` carrying `llm_providers` **and** `layer_models`, and both are disabled on the same `validationError`. On a project with nothing stored that message is *"Pick a default model — it is what every layer without its own uses."* — a fact about the **Models** tab. So the Providers tab's button cannot write the Providers tab, and the message beside it names neither the other tab nor the reason.

The cost is the credential. `ProviderEntryForm.apiKey` is write-only form state (`LLMProvidersPanel.tsx:51-60`) and `pendingCredentialWrites` runs only inside `save()` (`useLLMConfig.ts:287-289`), so every exit from the page discards it — after the user has already proved the connection works with **Check connection**.

### This is the only place in the product that behaves this way

Every other save in project settings writes its own tab's fields and waits on nothing elsewhere: General, Data Warehouse (`{warehouse}` + `warehouse-credentials`), Profile, each Advanced toggle, and the Embedding card that sits on the LLM Providers tab itself (`{embedding}` + `embedding-credentials`). The warehouse and embedding saves use the same two-step this one does — `updateProject` with their own field, then `setSecret` for their own key. The warehouse also settles the "but it is plural now" objection: `warehouses` is a plural array with per-entry credentials synthesised from a legacy singular `warehouse`, the same data shape as `llm_providers`, and it still saves itself from one tab.

Before #496 the LLM configuration followed that convention too: provider and model sat on one tab and were saved together, and the separate **Blurb Model** tab wrote `{blurb_llm}` alone. #496 re-cut those two tabs into **LLM Providers** and **Models**, moving provider and model apart, and left the save combined. The data model went plural, the tab boundary moved, and the per-tab save did not follow.

### Why it was left that way

`useLLMConfig.ts`'s header states it: one hook rather than two panels with two saves "because the halves are not independent: a layer row referencing a provider entry that has not been saved yet is a write the API refuses, and rightly."

That is half true, and the other half is this issue. The dependency runs **one way**. Rows → entries is real: a row cannot name an entry the server does not have. Entries → rows is not: `stampLLMConfigVersion` puts the version back to `0` whenever there are no rows, so "connections stored, no models" is an existing, gated, unrunnable state the API already supports. The Models tab genuinely needs the entries to exist. The Providers tab never needed the models — it inherited its sibling's constraint.

### The four invariants the combined save was carrying

| # | Invariant | Where it lives |
|---|---|---|
| 1 | Stored layer rows keep a model their connection serves | nothing server-side refuses a repoint; `editEntries` clears the model client-side only |
| 2 | Model-scoped settings written on an *entry* survive a save | `materialiseEntrySettings` moves them onto the rows at load; `entriesFrom` strips them from the entry, relying on the rows being written |
| 3 | The legacy mirror and `llm-credentials` name the same endpoint | `dualWriteLegacyLLM` returns early with no rows (`project_llm_layers.go:279-282`) |
| 4 | A legacy project's seeded model is not stood down unreviewed | `GetProjectLLMConfig` seeds only while **both** halves are empty (`project_llm_layers.go:556-559`) |

And two problems that are not about partial writes at all:

5. **No conditional write.** Any client-side guard is computed from state that may be stale, so two editors can race.
6. **Client validation does not mirror the server's.** `o3` as the default with no `table_descriptions` override passes `useLLMConfig.validationError` and is refused by `validateLLMLayerConfig` (`project_llm_layers.go:168-178`). So any rule of the form *"offer a separate save only when the combined one is unavailable"* misreads this case and strands the credential again.

---

## 2. The decision that reshapes the problem

**The default model moves onto the LLM Providers tab, beside the connection it is chosen from.** Agreed with Mohamed Shaaban on 2026-12-01.

This is the same boundary the rest of the product already draws. The warehouse tab holds the connection *and* `datasets` — the selection made within that connection — and saves them together. The default model is the LLM's equivalent: `validateLLMLayerConfig` already requires `layer_models.default` to name the reserved `default` entry and refuses any other id, so the default model is not merely *related* to that entry, it is intrinsically **that entry's model**. It has been rendered on the other tab as a label-plus-picker whose provider field is deliberately read-only text, with the explanation *"Edit this connection under Providers"* — a control that already points at the tab it belongs on.

After the move:

- **LLM Providers** holds the connections. The reserved `default` card gains the model every layer inherits, with its budgets, reasoning and prompt-cache settings. Its save writes the project's whole runnable configuration: `{llm_providers, layer_models}` plus the typed credentials.
- **Per-layer models** (the `Models` tab, relabelled) holds overrides only. Its save writes `{layer_models}` alone and never touches a connection.

### What that dissolves on its own

The fresh-project flow becomes: pick a provider, type the credential, **Check connection**, pick the default model from the models the check just reported, **Save**. One tab, one save, a complete valid configuration — so the credential has somewhere to go and nothing is waiting on another tab.

Three consequences worth stating, because they cut the work down rather than adding to it:

- **No new API surface.** My previous plan needed a dedicated credential-write endpoint only because the credential had nowhere to go. Save works now, so that endpoint is gone.
- **Invariant 2 needs no fix.** Every write that touches `llm_providers` now carries `layer_models` as well, so the rows that received the entry's model-scoped settings are always written in the same request. The strip in `entriesFrom` stays correct.
- **Invariant 3 needs no fix.** `dualWriteLegacyLLM`'s early return is only reached with no rows, and no save the page performs produces that state. The mirror is always rewritten from a configuration that has both halves.

Both remain real hazards for an API client doing the documented two-step, and both become follow-up issues (§10) rather than `TODO`s.

### The one coupling that remains, and why it is the right one

The per-layer tab cannot write an override onto a project that has no default pair — the row would name an entry the server may not have, and `validateLLMLayerConfig` requires a `default` row. So on an unconfigured project that tab shows what is needed and **no save control at all**, with a button through to LLM Providers. That is the real dependency, pointing one way, stated on screen.

There is a second, narrower one: the Providers tab's save carries the full `layer_models` map, so an override the user has made invalid on the other tab will be refused by the server. The message names that tab and what is needed. This cannot arise in the case this issue is about — a fresh project has no overrides — and the alternative is a merge semantic for `layer_models`, which the API does not have and which has no unambiguous way to express a deleted row. Whole-map writes stay the API's semantics; §5 is what makes them safe.

---

## 3. The design

### Server

**A. The repoint guard.** Invariant 1 is a real server-side hole, reachable by any client today and independent of this screen: a providers-only `PUT` that repoints an in-use entry leaves every layer on it asking the new endpoint for the old endpoint's model, on a project that stays `configured: true`. The handler already has the symmetric guard — `llmProviderRemovalConflict` (`project_llm_layers.go:222-266`) refuses removing an entry a layer still names and says what to reassign. Add its sibling:

```go
// llmProviderRepointConflict reports the STORED layer rows a providers-only
// write would leave naming a model their connection no longer serves.
func llmProviderRepointConflict(existing, incoming *models.Project) string
```

Called from `applyLLMLayerUpdate` inside the `providersSent` block and **only when `layer_models` was not also sent** — a write carrying both halves has said what the rows are, and `validateLLMLayerConfig` already judges them. So it never fires on anything the dashboard sends; it closes the hole for everyone else.

The predicate, per stored row:

- `len(existing.LayerModels) == 0` → `""`. Nothing stored can be stranded.
- Compare against `existing.EffectiveLLMProviders()`, not `existing.LLMProviders`, so a document written before the entries were materialised is covered.
- An id missing before or after is a removal; `llmProviderRemovalConflict` owns that message.
- The edit strands the row when the entry's **provider slug** changes, or its **`endpoint_id`** changes in either direction. `endpoint_id` is a connection key, not model-scoped (`llmlayer.ModelScopedKeys`, `project.go:487-493`), so it lives on the entry — but a row naming its **own** `endpoint_id` resolves through that whatever the entry says, and is left alone.
- Region, base URL and TLS are deliberately excluded: they do not redefine what the deployment serves in a way the row's model can be judged against, and refusing them would break providers-only writes that are correct today. This is the same rule `editEntries` (`useLLMConfig.ts:191-222`) already applies client-side, so both ends agree on what invalidates a model.

Message, in the shape of the removal conflict: `cannot repoint a provider still in use: "default" is still used by default, exploration — send layer_models with this write so those layers name a model the new connection serves`.

**B. The seed, per half.** `GetProjectLLMConfig` seeds both halves only while both are empty, so storing either one stands the other's seed down permanently. Seed them independently: `llm_providers` from the legacy fields when no entries are stored, `layer_models` from them when no rows are stored. The seed's job is "pre-fill what nobody has chosen", not "pre-fill only while nothing is stored", and `SeedFromLegacy` already returns the two halves separately. Two lines and a test. Not reachable from the page after this change, but it is reachable through the two-step the issue documents, and the acceptance criteria name it.

**C. The conditional write.** `llm_config_version` is a vocabulary generation (`0` or `ConfigVersion`), not a revision, so it cannot serve as a pin. Add `llm_config_revision`: server-owned, monotonic, bumped by any accepted write that changes `llm_providers` or `layer_models`, in `applyLLMLayerUpdate` after validation and in `applyLLMLayerCreate`. Returned by `GET …/llm/config` and `GET /projects/{id}`; accepted back as `if_llm_config_revision` on `PUT /projects/{id}`, and only consulted when the body carries an LLM field. A mismatch is `409` with the wording #598 already uses for Playbooks: *"this project's LLM configuration was changed by someone else while you were editing it — reload and re-apply your change"*.

This reuses the mechanism #598 shipped for `domain_packs.revision` — a server-owned field, stripped from request bodies, compared before the write, mapped to `409` in the handler (`domain_pack_repo.go:182-213`, `domain_packs.go:138-142`). One deliberate difference: that guard pins from `existing.Revision`, the document **the server** read for that request, which closes the server's own read-modify-write window and leaves a stale client free to overwrite. The hazard here is the stale client, so the pin comes from the request. Absent the field, behaviour is exactly as today, so no existing client breaks; the dashboard always sends it.

The comparison happens in the handler, against the document just read, rather than in a Mongo filter: `ProjectRepo.Update(ctx, id, p)` (`database/interfaces.go:16`) takes no condition, and adding one changes the interface and every implementation and mock. The residual window is one request wide, and both writes in it are complete valid configurations — the last-write-wins case that is out of scope either way (§5). The filter-level pin is the stricter option and is noted as such; it is not what this issue needs.

### Client

**D. Extract the shared row machinery.** The default row's editor is already a self-contained `<Card>` at the end of `LayerModelsPanel` (lines ~648-710), but it reads from helpers shared with the override rows: `loadModelsFor` / `reloadModelsFor` / `modelsFor` / `needsReload` / `cacheKeyFor` / `connectionUnsaved` and the `savedGeneration` cache reset, plus `renderModelSettings`, `selectModel` and the token-cap autofill. Moving the card without those would duplicate the live-model fetching, its caching and its generation guard — the parts with the subtlest history on this screen.

So extract, in two pieces, before anything moves:

- `useLiveLayerModels` — the fetch, the per-connection cache, the `savedGeneration` reset and the `connectionUnsaved` guard. Both panels call it.
- `LayerModelFields` — the per-row body: the model combobox with its Reload control, the wire override, the token caps, reasoning and prompt caching. Both panels render it.

The token-cap autofill bookkeeping (`autofilledRef`) currently spans the default row and the overrides — creating an override copies what the default autofilled (`LayerModelsPanel.tsx:559`). That ref moves into `useLiveLayerModels`, or the copy is dropped and a new override autofills from the catalog as it would anyway. Decide in code; either is correct, and the extraction must not leave the two components each holding half of it.

**E. `LLMProvidersPanel`.** The reserved `default` card gains a **Default model** section: `LayerModelFields` for the `default` row. Nothing else changes about the card — the provider, auth and connection fields stay as they are. The model list comes from `useLiveLayerModels`, with the models **Check connection** just reported available immediately, since that check and this picker are now on the same card. Secondary cards get no model field: a secondary entry exists to be named by an override, and the default row may not point at one.

The card already renders `TestConnectionButton target="llm"` (`LLMProvidersPanel.tsx:456-458`), and the default row's editor carries its own *"Test default model"* with the same target. Consolidate to one (Rule 6).

**F. `LayerModelsPanel`.** Loses the default card. Keeps the overrides accordion, their per-layer `LayerModelFields`, and **Apply to all** — which clears the overrides to match the default, an action about the overrides, so it belongs here. Gains a read-only one-line summary of the default pair with a button to LLM Providers, so an override reads in context. Renders **no save control** when the project has no stored default pair.

**G. `useLLMConfig`.** `save()` keeps its name, signature and behaviour — it writes both halves and the credentials, which is exactly what the Providers tab now needs, and renaming it would break the overlaid pack-generation wizard that consumes it. Add:

- `saveModels()` → `PUT {layer_models}` plus the revision pin. No credentials: the per-layer tab has no credential field.
- `validationTab: 'providers' | 'models' | null`, naming which tab owns `validationError`. The four entry messages and **the default-model message** are now `'providers'`; the two override messages are `'models'`. That reassignment is the headline fix: the message that used to be unactionable on the Providers tab is now about a field on it.
- `configRevision`, carried from the load and sent with both writes; refreshed from each response.

**H. `page.tsx`.** The Providers tab keeps **Save LLM configuration** — the label is accurate now that the tab holds the whole runnable configuration, and it can finally write. The `Models` tab is relabelled **Per-layer models** with its `?tab=models` value unchanged so existing links keep working, and gets **Save per-layer models**. Both alerts render through a new `LLMSaveBlockedAlert`, which adds "this is on the *X* tab" and a button that switches to it only when the owning tab is not the one being read.

---

## 4. What becomes of the four invariants

| # | Invariant | Closed by |
|---|---|---|
| 1 | Stored rows keep a serviceable model | **A**, server-side, for every client; plus `editEntries` clearing and re-asking on the page |
| 2 | An entry's model-scoped settings survive | the re-cut: every write touching `llm_providers` now carries `layer_models`. No code change |
| 3 | Mirror and credential name one endpoint | the re-cut: the page never writes providers with no rows, so the early return is unreachable from it. Follow-up for API clients |
| 4 | A legacy project's seeded model stands | **B**, and the re-cut independently |
| 5 | No conditional write | **C** |
| 6 | Client validation ≠ server's | the re-cut: the Providers save no longer depends on the Models tab's validity, so a server-only rule cannot strand a credential |

---

## 5. Concurrency — the decision

The issue asks for one of two answers, decided explicitly. **This design takes the first: the write is conditional on a configuration revision, and a stale save is refused with a message telling the user to reload.**

Option 2 — "the chosen design cannot invalidate another editor's stored models" — is not available here and should not be claimed. Both tabs write the `layer_models` map in full, so a Providers save from a page loaded before another editor added an override would replace it. That is what **C** exists for.

With **C** in place, the three hazards are each accounted for:

1. **A stale editor's write is refused**, not merged and not silently applied, by the revision pin.
2. **A current providers-only write that would strand stored rows is refused** by **A**, independently of any revision, for this dashboard and every other client.
3. **Two complete, valid configurations saved at the same instant** are last-write-wins, within the one-request window the handler-level comparison leaves. That replaces one configuration with another rather than invalidating either, and is the behaviour of every other field on this page. Out of scope, and stated rather than hidden.

---

## 6. Files to change

### Server (Go)

| File | Change |
|---|---|
| `services/api/internal/handler/project_llm_layers.go` | **A** `llmProviderRepointConflict` + helper and call site; **B** per-half seeding in `GetProjectLLMConfig`; **C** the bump in `applyLLMLayerUpdate` / `applyLLMLayerCreate` |
| `services/api/internal/handler/projects.go` | **C** read `if_llm_config_revision` from the body, compare against the document read, `409`; confirm a body-supplied `llm_config_revision` is never copied onto the stored project |
| `services/api/models/project.go` | **C** `LLMConfigRevision int` beside `LLMConfigVersion` (`project.go:86-91`) |
| `services/agent/internal/models/project.go` | the agent's copy of the field, so the two cannot drift on a document they both decode |
| `services/api/internal/handler/project_llm_layers_test.go` | **A**, **B**, **C** tests |

### Client (dashboard)

| File | Change |
|---|---|
| `ui/dashboard/src/components/projects/useLiveLayerModels.ts` | **new** — **D**, the live-model fetch, cache and generation guard |
| `ui/dashboard/src/components/projects/LayerModelFields.tsx` | **new** — **D**, the per-row editor body |
| `ui/dashboard/src/components/projects/LLMProvidersPanel.tsx` | **E** the default model on the reserved card; one connection test, not two |
| `ui/dashboard/src/components/projects/LayerModelsPanel.tsx` | **F** overrides only; default-pair summary; no save control while unconfigured |
| `ui/dashboard/src/components/projects/useLLMConfig.ts` | **G** `saveModels`, `validationTab`, `configRevision` |
| `ui/dashboard/src/components/projects/LLMSaveBlockedAlert.tsx` | **new** — **H** |
| `ui/dashboard/src/app/projects/[id]/settings/page.tsx` | **H** the two scoped controls, the tab relabel, the attributed alerts |
| `ui/dashboard/src/lib/api.ts` | `llm_config_revision` on the config response, `if_llm_config_revision` on the update payload |
| `ui/dashboard/src/__tests__/…` | `useLLMConfig`, `LLMProvidersPanel`, `LayerModelsPanel` extended; `SettingsLLMSaveControls.test.tsx` new |

`ProvidersPanel` (`variant="wizard"`) renders both panels on one screen with one `save()`. It keeps working unchanged, and gets better: the default model now appears beside the connection in the wizard too. `save()` keeps its name for exactly this reason.

**No plugin-overlaid dashboard file is touched.** Checked path-exactly against the overlay's `main`: it carries none of these paths. The overlaid pack-generation wizard consumes the hook through `validationError`, `save()` and `configured`, all of which keep their current meaning.

### Docs

| File | Change |
|---|---|
| `docs/guides/configuring-llm.md` | the default model now lives with the connection, and why; the per-layer tab is overrides only; the revision guard and its `409` |
| `docs/reference/api.md` | `llm_config_revision` on `GET …/llm/config` and `GET /projects/{id}`; `if_llm_config_revision` and the `409` on `PUT /projects/{id}`; the per-half seeding note |
| `docs/reference/data-models.md` | the new project field |
| `CHANGELOG.md` | `## [Unreleased]` — `### Fixed` for the save, `### Added` for the revision guard |

---

## 7. Phases

**Phase 0 — base.** Rebase onto `origin/main`. PR #603 is **open** and touches `LLMProvidersPanel.tsx` (the `isDefault` predicate at line 282) and `useLLMConfig.ts` (the default-entry validation message at line 239). It should land first; otherwise rebase and keep its wording. This plan's **E** edits the same card, so the overlap is real and small.

**Phase 1 — server A: the repoint guard.** Isolated, no client dependency, and valuable on its own.

**Phase 2 — server B and C: per-half seeding and the revision.** The field, the bump, the pin, the `409`, both model copies.

**Phase 3 — client D: the extraction, with no behaviour change.** `useLiveLayerModels` and `LayerModelFields` land first and `LayerModelsPanel` is rewired onto them *in place*, still rendering the default card where it is. The existing `LayerModelsPanel` tests must pass untouched at the end of this phase — that is what makes the extraction provably inert before anything moves.

**Phase 4 — client E and F: the move.** The default model onto the reserved card; the default card out of `LayerModelsPanel`; the summary line in; the duplicate connection test consolidated.

**Phase 5 — client G and H: the two saves.** `saveModels`, `validationTab`, `configRevision`, the two controls, the tab relabel, the attributed alerts.

**Phase 6 — tests.** §8.

**Phase 7 — docs and CHANGELOG.**

**Phase 8 — live verification.** The issue's measurements come from a live stack and so should the proof. Stand up API + Mongo + Qdrant + `next dev` on free ports (`ss -ltn` first), with authentication and license gating switched off for the run, and walk four cases: (a) the issue's repro on a genuinely unconfigured project — provider, credential, Check connection, default model, **Save**, reload, confirm the credential stored and `configured: true`; (b) a legacy project's one-pass review-then-save; (c) an override added on the per-layer tab and saved alone; (d) two tabs open, the second saving after the first, confirming the `409` and its message. Record before and after. Report honestly if the stack cannot be stood up rather than claiming a check that did not run.

**Phase 9 — `make build`, `make test-go`, `make lint-go`, `make test-ui`, `make lint-ui`, `make lint-docs`, `tsc --noEmit`, `go vet -tags=integration ./...`; then the Codex review loop until a round is clean.**

---

## 8. Test strategy

### Go

**A — the repoint guard, on a fixture that actually has stored rows.** A configured project with `llm_providers: [default:bedrock]` and `layer_models: {default: …opus, exploration: …opus}`; a providers-only `PUT` repointing `default` to `ollama` → `400`, the message naming `default` and both layers, and the **stored** project unchanged: still `bedrock`, still `configured: true`, still the model it had. Then: the same write **with** `layer_models` → `200`; a repoint of an entry no row names → `200`; a write that only adds an entry, or changes only a `region` → `200`; a providers-only write on a project with no stored rows → `200`; an `endpoint_id` appearing on an in-use entry → `400`, and on an entry whose row carries its own `endpoint_id` → `200`. The existing legacy-mirror tests (`TestUpdate_ALegacy…ProviderChangeMovesEveryLayerOnThatEntry`) must keep passing: that path takes the `!providersSent && !layersSent` branch and moves the rows' models itself, so the guard must not reach it.

**B — per-half seeding.** A legacy project with `llm_providers` stored and no rows still reports a seeded `layer_models` from its legacy model; with rows stored and no entries, a seeded `providers`; with both stored, neither. And `seeded` reports per half rather than as one flag for both.

**C — the revision.** It starts absent and reaches 1 on the first LLM write; it bumps on a write that changes either half and **not** on an unrelated project edit (a rename) or on a write that changes nothing; a `PUT` whose `if_llm_config_revision` matches is applied; a stale one is `409` with the stored project untouched; a request with no `if_llm_config_revision` is applied regardless, so existing clients are unaffected; a body-supplied `llm_config_revision` is ignored rather than stored.

**The gate, unchanged.** A project with connections and no rows is still `llm_config_version: 0`, still reports `llm_config_required: true`, and `POST /projects/{id}/discover` still refuses it — the existing `TestStartRun_RefusesAnUnconfiguredProjectAndNamesSettings` covers the refusal; the new assertions cover the two flags after each kind of write.

### UI

**D — the extraction is inert.** The existing `LayerModelsPanel` tests pass unchanged after Phase 3. That is the phase's exit condition, not an afterthought.

**E — the default model on the Providers tab.** On a fresh project: picking a provider, typing a credential and running **Check connection** offers the discovered models in the default card's picker; choosing one clears `validationError`; **Save LLM configuration** sends one `updateProject` with **both** `llm_providers` and `layer_models`, then the credential, in that order; the credential is stored under `llm-credentials`; `seeded` goes false and `configured` true. A secondary card offers no model field. Exactly one connection-test control on the reserved card.

**F — the per-layer tab.** On an unconfigured project it renders **no** save control, names LLM Providers and offers a button to it. On a configured project, editing an override and pressing **Save per-layer models** sends `{layer_models}` **without** `llm_providers`, with the default row carried unchanged. **Apply to all** still clears the overrides to the default and saves.

**G/H — the messages and the controls.** `validationTab` is `'providers'` for the four entry messages **and** for the missing-default-model message, `'models'` for the two override messages. An alert whose owning tab is not the rendered one says so and offers the switch; one whose owner is the rendered tab does not. Each control's accessible name says what it writes.

**Not losing anything — the invariants, from the client.**

- **1** — a fixture with stored rows: repointing the default entry clears the rows' models, `validationError` asks for one with `validationTab: 'providers'`, and the save is blocked until it is re-chosen; once it is, `save()` sends both halves in one request.
- **2** — a fixture whose **entry** carries `{max_input_tokens: '8192', wire_override: 'openai-compat'}` with stored rows: both saves preserve them. `save()` sends them on the rows and strips them from the entry; `saveModels()` sends them on the rows and leaves the entry alone. Neither loses either key.
- **4** — a legacy seeded project: the one-pass review-then-save works from the Providers tab, and no save the page performs writes `llm_providers` without `layer_models`. Asserted on the request payloads, since that is the property that makes the seed safe.
- **6** — the `o3` case: client validation passes, the save is enabled, `updateProject` rejects with `layer_models[default]: reasoning-class models are too slow for this layer`, the error is shown, and the typed credential is still in the form so the corrected save stores it. Nothing is stranded because nothing was waiting on another tab.
- **5** — a `409` from either save surfaces the reload message and leaves the form intact.

---

## 9. Risks

| Risk | Mitigation |
|---|---|
| **The extraction (D) is the largest single piece and touches the most-debugged code on this screen** — the live-model cache, the `savedGeneration` guard, the `connectionUnsaved` early return, the autofill ref. | Phase 3 lands it with no behaviour change and the existing tests unchanged as the exit condition. The move (Phase 4) then has a known-good base. The autofill ref spanning both components is called out explicitly rather than discovered. |
| **Moving a control users know.** The default model is where people look for it. | It moves *onto* the card for the connection it belongs to, which is where its provider field already told them to go, and the per-layer tab keeps a one-line summary with a button back. Worth a line in the CHANGELOG under Fixed. |
| **A new project field (C) must be server-owned.** A client round-tripping `GET /projects/{id}` into a `PUT` must not be able to set it. | Explicit test that a body-supplied value is ignored, the same defence `domain_packs` applies to `revision` and `_id`. |
| **The handler-level revision comparison leaves a one-request window.** | Stated in §5. The hazard being closed is the stale editor, which it closes fully. The filter-level pin would need a `ProjectRepo` interface change and is noted, not taken. |
| **A refused save from an invalid override on the other tab.** | Attributed and actionable, and unreachable in the fresh-project case this issue is about. The alternative — a merge semantic for `layer_models` — has no unambiguous way to express a deleted row. |
| **The repoint guard refuses something that is fine today.** | Narrow predicate (provider slug, entry `endpoint_id`), only with *stored* rows naming that entry, never when both halves are sent. Three explicit no-false-refusal tests. Blast radius is API clients; this dashboard always sends both halves. |
| **Conflict with the open PR #603** at `LLMProvidersPanel.tsx:282` and `useLLMConfig.ts:239`. | #603 lands first, or rebase and keep its wording. |

---

## 10. Follow-up issues to open (Rule 3)

Both are pre-existing, neither is made worse here, and neither is reachable from the settings page after this change. They get issues, not `TODO`s.

1. **`dualWriteLegacyLLM` returns early with no rows, and `project.llm` is an ungated read path.** An API client's providers-only write on a legacy project leaves the mirror naming the old endpoint while `llm-credentials` may hold a key typed for the new one. Worse than the issue states: an agent image older than the API reads `project.llm` and does **not** consult `llm_config_version`, so it is not held back by the gate — it would call the new endpoint with the old endpoint's model. The fix is to write the mirror from the new default entry with **no model** when there are no rows, so such an image fails to build rather than making a wrong call. The repoint guard (**A**) already reduces the reachable cases.
2. **`materialiseEntrySettings` / `entriesFrom` is a client-side compensation for a server-side partition.** An entry written through the API can carry model-scoped keys; the dashboard moves them onto the rows at load and strips them from the entry on save. `SeedFromLegacy` already performs exactly this partition server-side (`project.go:333-337`). Doing it once, at write time, would delete the client-side dance and the invariant it protects.

---

## 11. Out of scope

- **Last-write-wins between two complete, valid configurations** saved in the same instant. §5.
- **A merge semantic for `layer_models`.** §2.
- **Mirroring server-only validation rules in client validation.** It duplicates a server rule where it will drift, and `refuses_reasoning_models` already reaches the picker as data for the warning. The re-cut is what stops the rule stranding anything.
- **The creation wizard's credential buffering.** #484 ruled it out because the wizard creates the project in one `POST` at the end, so there is no project to write a secret against. Unchanged here, and genuinely different: on the settings page the project exists.
- **Renaming the LLM Providers tab.** Its label stays; only `Models` is relabelled, since it no longer owns the default.

---

## 12. Acceptance criteria → where each is met

| Criterion | Where |
|---|---|
| A credential entered on the Providers tab persists from that tab | §2 — the tab's save works, because the default model is on it |
| After a reload the card shows **Credentials saved**, key under `llm-credentials` | **E**; UI + Go tests |
| The project stays gated until the default layer has a model | unchanged `stampLLMConfigVersion`; the per-layer tab offers no save while unconfigured; Go tests on both flags |
| A layer row can never reach the server naming a connection the server lacks | **F** — the per-layer save writes rows only, on a configured project, and the Providers save carries both halves in one request |
| A repoint on a project with stored rows cannot be persisted without the rows | **A** server-side; `editEntries` client-side; Go test on a stored-rows fixture |
| An entry's `wire_override` / token caps survive any save the page performs | the re-cut; UI test on both saves |
| A legacy project never ends with mirror and credential on different endpoints | the re-cut; follow-up §10.1 for API clients |
| A legacy project's seeded model is not stood down | **B**, and the re-cut; Go + UI tests |
| Each control is named for what it writes; none that cannot write its tab | **H**, and **F**'s absent control |
| A blocked save says which tab and what is needed | `validationTab` + `LLMSaveBlockedAlert` |
| A server-only validation rule never strands the credential | the re-cut — the Providers save does not depend on the other tab's validity |
| Concurrency, decided explicitly | §5 — option 1, the revision guard |

---

**This is a PLAN for review. No implementation is included in this PR; the build follows after approval.**

Closes #604

— Co-coded with Jale 🤖
