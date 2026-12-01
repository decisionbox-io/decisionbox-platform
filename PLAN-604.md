# Plan — #604: a connection's credential cannot be saved until a model is chosen on another tab

## 1. The problem, restated

Project settings shows the LLM configuration on two tabs, **LLM Providers** and
**Models**, each with a button reading *Save LLM configuration*. Both buttons
call the same `useLLMConfig.save()`, which sends one
`PUT /api/v1/projects/{id}` carrying `llm_providers` **and** `layer_models`,
and is disabled whenever `validationError` is non-null. On a project with
nothing stored, `validationError` is
*"Pick a default model — it is what every layer without its own uses."* — a
fact about the **Models** tab. So the Providers tab's button cannot write the
Providers tab, and the message beside it names neither the other tab nor the
reason.

The cost is the credential. `ProviderEntryForm.apiKey` is write-only form
state (`LLMProvidersPanel.tsx:51-60`); `pendingCredentialWrites` only runs
inside `save()` (`useLLMConfig.ts:287-289`). Every exit from the page —
reload, tab switch that remounts, navigation — discards it, after the user has
already proved the connection works with **Check connection**.

#581 / PR #603 fixes the *permanent* dead end on the same screen (the reserved
`default` slot could be renamed or deleted). It deliberately does not touch
this. An attempt at this during #603 was withdrawn after three review rounds
found seven defects, two of them silent data loss; the issue records them so
the design starts from them.

### What is not the obstacle

The API already applies the two halves independently. `applyLLMLayerUpdate`
(`services/api/internal/handler/project_llm_layers.go:623-759`) reads
`sentFields` and assigns `existing.LLMProviders` only when `llm_providers` was
sent, `existing.LayerModels` only when `layer_models` was sent.
`stampLLMConfigVersion` puts the version back to `0` whenever there are no
rows, so *"connections stored, no models"* is an existing, gated, unrunnable
state.

### What the obstacle actually is

The combined save is load-bearing for four invariants, every one of which
breaks when only the providers half is written:

| # | Invariant | Where it lives |
|---|---|---|
| 1 | Stored layer rows keep a model their connection serves | nothing server-side refuses a repoint; `editEntries` clears the model client-side only |
| 2 | Model-scoped settings written on an *entry* survive a save | `materialiseEntrySettings` moves them onto the rows at load; `entriesFrom` strips them from the entry, relying on the rows being written |
| 3 | The legacy mirror and `llm-credentials` name the same endpoint | `dualWriteLegacyLLM` returns early with no rows (`project_llm_layers.go:279-282`) |
| 4 | A legacy project's seeded model is not stood down unreviewed | `GetProjectLLMConfig` seeds only while **both** halves are empty (`project_llm_layers.go:556-559`) |

Plus two problems that are not about partial writes and will bite any design:

5. **No conditional write.** Any client-side guard is computed from state that
   may be stale, so two tabs can race.
6. **Client validation does not mirror the server's.** `o3` as the default
   with no `table_descriptions` override passes `useLLMConfig.validationError`
   and is refused by `validateLLMLayerConfig` (`project_llm_layers.go:168-178`).
   So any rule of the form *"offer the separate save only when the combined one
   is unavailable"* misreads this case and strands the credential again.

---

## 2. The design

Three parts. The first is the fix; the second and third make the invariants
properties of the server and of the page rather than of a client convention.

### Part A — a credential write that touches no project field, gated server-side

Every one of the four invariants is a property of the **project document**. So
write the credential and nothing else:

```
PUT /api/v1/projects/{id}/llm/providers/{providerID}/credential
{"value": "…"}
```

…and refuse it in every state where the key could be mis-paired. The server
rule is the issue's own phrasing, made checkable:

> safe where the key is in use by nothing, which is where the server has
> described no connection for the project

That is exactly `len(project.EffectiveLLMProviders()) == 0` —
`EffectiveProviders` (`libs/go-common/llmlayer/project.go:125-151`) returns
entries when `llm_providers` is stored, or synthesises them from
`project.llm` / `project.blurb_llm`, and `SeedFromLegacy` returns `nil, nil`
when it is empty (`project.go:315-319`). So the predicate is one condition
covering both the stored and the legacy case, and it is the same fact the
client sees as `providers: []` from `GET …/llm/config`.

Scope, deliberately narrow:

- **Reserved ids only** (`default`, `blurb`). Their secret keys are fixed
  (`llmlayer.CredentialsKey`). A secondary entry's key is derived from a name
  that can still change, and the secret backends have no `DELETE`
  (`neutraliseProviderSecrets`, `project_llm_layers.go:882-909`), so writing
  one early can orphan a secret.
- **Only while the project describes no connection.** This is a precondition,
  not a client convention: `409 Conflict` otherwise, with a message telling the
  user to reload. Rotation on a configured project keeps going through the
  existing combined save — unchanged.
- Admin role, like the existing secrets routes; `403` in managed mode, like
  `SecretsHandler.Set` (`secrets.go:41-44`).

This is what the issue calls *"a narrower option worth evaluating first"*, and
it is the option this plan takes. The connection itself (provider, region,
base URL) is still saved with the models, in one request. §3 says why that is
the right line to draw and what the alternatives cost.

### Part B — the server refuses a repoint that strands stored rows

Invariant 1 is a real server-side hole, reachable by any client today and
independent of this screen: a providers-only `PUT` that repoints an in-use
entry leaves every layer on it asking the new endpoint for the old endpoint's
model, on a project that stays `configured: true`.

The handler already has the symmetric guard: `llmProviderRemovalConflict`
(`project_llm_layers.go:222-266`) refuses removing an entry a layer still
names, and tells the user what to reassign. Add its sibling:

```go
// llmProviderRepointConflict reports the STORED layer rows a providers-only
// write would leave naming a model their connection no longer serves.
func llmProviderRepointConflict(existing, incoming *models.Project) string
```

Called from `applyLLMLayerUpdate`, in the `providersSent` block and **only
when `layer_models` was not also sent** — a write that carries both halves has
said what the rows are, and `validateLLMLayerConfig` already judges them.

The predicate, per stored row:

- `len(existing.LayerModels) == 0` → return `""`. Nothing stored can be
  stranded, and this is the state Part A's flow and the issue's measurements
  both live in.
- Compare against `existing.EffectiveLLMProviders()`, not
  `existing.LLMProviders`, so a document written before the entries were
  materialised is covered too.
- An id missing before or after is a removal — `llmProviderRemovalConflict`
  owns that message.
- The edit strands the row when the entry's **provider slug** changes, or the
  entry's **`endpoint_id`** changes in either direction (appears, changes,
  disappears). `endpoint_id` is a connection key, not model-scoped
  (`llmlayer.ModelScopedKeys`, `project.go:487-493`), so it lives on the
  entry — but a row naming its **own** `endpoint_id` resolves through that
  whatever the entry says, and is left alone.
- Region, base URL and TLS are deliberately **not** in the predicate. They do
  not redefine what the deployment serves in a way the row's model can be
  judged against, and refusing them would break providers-only writes that are
  fine today. This is the same rule `editEntries`
  (`useLLMConfig.ts:191-222`) already applies client-side, so the two ends
  agree on what invalidates a model.

Message, in the shape of the removal conflict:

```
cannot repoint a provider still in use: "default" is still used by default,
exploration — send layer_models with this write so those layers name a model
the new connection serves
```

No existing test performs a providers-only write that repoints an in-use entry
on a project with stored rows: the only providers-only bodies in
`project_llm_layers_test.go` are the removal-conflict test (already `400`) and
the explicit reset (`{"llm_providers": [], "layer_models": {}}`, which sends
both halves). The legacy-mirror paths
(`mirrorLegacyLLMOntoDefaultLayer`, `mirrorLegacyBlurbOntoTableDescriptions`)
take the `!providersSent && !layersSent` branch and already move the rows'
models themselves, so the guard cannot reach them.

### Part C — the page says what each control writes, and which tab blocks it

- **Providers tab** gains **Save credentials**, shown only while the server
  describes no connection *and* a reserved entry has a credential typed. It
  calls Part A and writes nothing else.
- The combined control is renamed **Save connections and models** on both
  tabs, with a one-line description, because that is what the one `PUT` does.
- `validationError` gains `validationTab`, naming which tab owns the message.
  When it is not the tab being read, the alert says so and offers a button that
  switches to it. The blocked Providers tab therefore reads *"Pick a default
  model … — this is on the **Models** tab"* with a way through, instead of a
  dead button and a message about neither.
- **Save credentials** is gated on *"the server describes no connection"*,
  **never** on whether the combined save is available. That is precisely the
  trap problem 6 describes: a server-only rule such as the
  table-descriptions reasoning refusal passes client validation, so a control
  conditioned on the combined save being unavailable would not be shown, and
  the credential would be stranded by the `400`. Conditioned on the stored
  state instead, it is there before, during and after a rejected combined save.
- The typed key is **not** cleared after a credential-only save. **Check
  connection** for an unstored entry goes in flight with the form's own values
  (`LLMProvidersPanel.tsx:393-441`), so clearing the field would break the one
  affordance that proves the connection. The write is an idempotent upsert, so
  a later combined save re-writing the same value is a no-op by value; we add
  no change-tracking state, which would mean holding a second copy of the
  credential to compare against.

---

## 3. Alternatives considered, and why not

**A providers-only project write from the Providers tab.** The obvious reading
of "let the tab save its own tab", and the one withdrawn during #603. It
breaks all four invariants at once and needs each closed separately. Rejected.

**A providers-only write guarded by a server precondition** (write the
connection *and* the credential while the project describes no connection).
Strictly more useful than Part A — the provider and region would survive a
reload too, and the Models tab could then ask the server for the model list
instead of relying on the cross-tab `discoveredModels` channel. It is also
safe: with no stored entries there are no rows to strand (1), no entry
settings to lose (2), no mirror to mis-pair (3), and the seed for a project
with no legacy fields is empty, so standing it down loses nothing (4).

Not taken, for two reasons. It writes the project document, so it needs its
own argument against each of the four invariants rather than being unable to
reach them; and the issue's acceptance criteria ask for the credential, not the
connection. §9 records it as the first thing to do if "save the connection
separately" is wanted later — the server precondition this plan adds is the
same one it would need.

**A general revision precondition on `PUT /projects/{id}`** (problem 5's
option 1, applied across the board). Much larger: a revision field, a
precondition on every half of every write, and a client that carries it.
Part A gets the non-staleness where the new write needs it with one predicate;
Part B removes the state a stale write could create. §6 is the explicit
concurrency decision.

**Mirroring the server's reasoning rule in client validation.** Would make the
combined save's availability honest in the `o3` case — and is the wrong
direction: it duplicates a server rule in a second place, where it will drift,
and `refuses_reasoning_models` already reaches the picker as data for the
*warning*. Problem 6 is answered by not conditioning the credential control on
the combined save at all.

**Putting the precondition on `PUT /secrets/{key}`.** Cannot be done: that
route is the legitimate rotation path for a configured project, so a
precondition there would break rotation.

---

## 4. Files to change

### Server (Go)

| File | Change |
|---|---|
| `services/api/internal/handler/project_llm_credential.go` | **new** — `(*SecretsHandler).SetLLMProviderCredential` |
| `services/api/internal/server/server.go` | route, inside the existing `if secretProvider != nil` block (~line 374) |
| `services/api/internal/handler/project_llm_layers.go` | `llmProviderRepointConflict` + helper, beside `llmProviderRemovalConflict`; call site in `applyLLMLayerUpdate` |
| `services/api/internal/handler/project_llm_credential_test.go` | **new** |
| `services/api/internal/handler/project_llm_layers_test.go` | repoint-guard tests |

`SecretsHandler` already holds both a `secrets.Provider` and a
`database.ProjectRepo` (`secrets.go:13-20`) and already does the managed-mode
guard, so it owns the new write; the LLM-specific precondition goes in its own
file rather than into the generic `secrets.go`.

### Client (dashboard)

| File | Change |
|---|---|
| `ui/dashboard/src/lib/api.ts` | `setLLMProviderCredential(projectId, providerId, value)` beside `setSecret` (~line 2437) |
| `ui/dashboard/src/components/projects/useLLMConfig.ts` | `describesConnection`, `storableCredentialIds`, `saveCredentials`, `savingCredentials`, `validationTab` |
| `ui/dashboard/src/components/projects/LLMSaveBlockedAlert.tsx` | **new** — the tab-attributed alert |
| `ui/dashboard/src/app/projects/[id]/settings/page.tsx` | the two controls on the `ai` tab, the rename on both, the attributed alert (lines ~479-528) |
| `ui/dashboard/src/components/projects/LLMProvidersPanel.tsx` | a line beside **Credentials saved** when the entry's connection is not stored |
| `ui/dashboard/src/__tests__/useLLMConfig.test.tsx` | extended |
| `ui/dashboard/src/__tests__/LLMProvidersPanel.test.tsx` | extended |
| `ui/dashboard/src/__tests__/SettingsLLMSaveControls.test.tsx` | **new** — the two controls, the attribution, the `o3` case |
| `ui/dashboard/src/__tests__/SettingsLLMLoadFailure.test.tsx` | the button name it asserts the absence of |

`ProvidersPanel.tsx` (`variant="wizard"`) renders both halves on **one
screen** with one save, so *Save LLM configuration* is accurate there and the
tab attribution has no meaning. Left alone — the hook's additions are additive
and the wizard ignores them.

**No plugin-overlaid dashboard file is touched.** Checked path-exactly
against the overlay's `main`: it carries none of these paths — no
`ui/src/components/projects/useLLMConfig.ts`, no `LLMProvidersPanel.tsx`, no
`app/projects/[id]/settings/page.tsx`, no `ProviderCredentialsPhase.tsx` and no
`lib/api.ts`. The overlaid pack-generation wizard consumes the hook through
`validationError`, `save()` and `configured`, all of which keep their current
meaning.

### Docs

| File | Change |
|---|---|
| `docs/reference/api.md` | the new endpoint, under **Secrets** beside `PUT …/secrets/{key}` (~line 1244), and a note on `GET …/llm/config` that `providers: []` is the state it is allowed in |
| `docs/guides/configuring-llm.md` | a subsection under **Credentials** (~line 464): storing the credential before a model is chosen, why it is reserved-ids-only, and that the connection is saved with the models |
| `CHANGELOG.md` | `## [Unreleased]` → `### Fixed` (and `### Added` for the endpoint) |

---

## 5. Phases

**Phase 0 — base.** Rebase onto `origin/main`. PR #603 is **open** and touches
`LLMProvidersPanel.tsx` (the `isDefault` predicate at line 282) and
`useLLMConfig.ts` (the default-entry validation message at line 239). If it has
merged, rebase on top of it and keep its message wording; if not, this PR
conflicts with it in those two places and #603 should land first. Flagged in
§8.

**Phase 1 — server: the conditional credential write.**
`SetLLMProviderCredential`, in this order so each refusal is the most specific
one available:

1. project lookup → `404`
2. `llmlayer.ValidateProviderID` then `llmlayer.IsReservedProviderID` → `400`
3. `managedai.IsManagedSecretKey(llmlayer.CredentialsKey(providerID))` → `403`
4. body decode, empty value → `400`
5. `len(project.EffectiveLLMProviders()) > 0` → `409`
6. `secretProvider.Set(ctx, projectID, llmlayer.CredentialsKey(providerID), value)`
   → `500` on failure, else `200` with `{key, masked, status}` — the same body
   `SecretsHandler.Set` returns, masked through `secrets.MaskValue`.

Logged like `Secret set`: project id and key, never the value (Rule 5).

**Phase 2 — server: the repoint guard.** Part B, plus its call site.

**Phase 3 — client: the hook and the API client.** `api.ts` first, then
`useLLMConfig`:

- `describesConnection` ← `cfg.providers.length > 0`, set once at load. A
  load-time fact, never recomputed from edits, so no edit can open the gate.
- `storableCredentialIds` ← form entries whose `id` is reserved and whose
  `apiKey` is non-empty, or `[]` when `describesConnection` or `!projectId`.
- `saveCredentials()` → writes each of those through the new route, then
  refreshes `secrets` best-effort (the badge needs admin; a `403` there must not
  report the save as failed — the same reasoning as `save()`'s own refresh,
  `useLLMConfig.ts:296-305`). Bumps `savedGeneration`, because a credential
  changed and `LayerModelsPanel` keys its cache on the connection, which has
  not (`LayerModelsPanel.tsx:378-391`); the panel's own
  `connectionUnsaved` guard makes the resulting re-attempt a no-op here. Leaves
  `seeded`, `configured`, `savedIds`, `savedEntries` and `isNew` **untouched** —
  nothing about the project moved. Returns a boolean, reports failure as a
  notification, like `save()`.
- `savingCredentials`, so the two buttons spin independently.
- `validationTab`: `'providers'` for the four entry-side messages
  (`useLLMConfig.ts:238-249`), `'models'` for the three row-side ones
  (`251-260`), `null` when valid.

**Phase 4 — client: the tabs.** `LLMSaveBlockedAlert` takes the message, the
owning tab and the tab being rendered, and adds the attribution plus a
**Go to Models** / **Go to LLM Providers** button only when they differ. Wired
into both panels; `page.tsx` already owns `activeTab` and the `?tab=` query
sync (lines 138-158).

**Phase 5 — tests.** §7.

**Phase 6 — docs + CHANGELOG.**

**Phase 7 — live verification.** The issue's measurements come from a live
stack and so should the proof. Stand up API + Mongo + Qdrant + `next dev` on
free ports (`ss -ltn` first), with authentication and license gating
switched off for the run, against a genuinely unconfigured project
(`GET …/llm/config` → `providers: []`, `seeded: true`), and walk the issue's
repro: provider, credential, **Check connection**, **Save credentials**,
reload, confirm **Credentials saved** with the key in the secret store and
`llm_config_version: 0`; then the Models tab, a model, **Save connections and
models**, `configured: true`. Record before/after. Report honestly if the
stack cannot be stood up rather than claiming a check that did not run.

**Phase 8 — `make build`, `make test-go`, `make lint-go`, `make test-ui`,
`make lint-ui`, `make lint-docs`, `tsc --noEmit`,
`go vet -tags=integration ./...`; then the Codex review loop until a round is
clean.**

---

## 6. Concurrency — the decision

The issue asks for one of two answers, decided explicitly. **This design takes
the second, and gets the first for the one write that is new.**

*The chosen design cannot invalidate another editor's stored models.*

1. The only project write the settings page performs is the combined one, which
   always carries **both** halves in a single `PUT`. A layer row can never
   reach the server naming a connection the server does not have, and a
   connection can never reach the server without the rows that depend on it.
2. **Part B removes the state a stale write could create.** The invalidation
   problem 5 describes — *"two tabs open, one loaded before the other
   configured the project, and the first can still write a connection that
   invalidates the second's stored models"* — is a providers-only write that
   repoints an in-use entry. The server now refuses it. So it is unreachable
   regardless of how stale any client's view is, by this dashboard or by any
   other client.
3. **The new credential write is conditional, server-side.** It writes no
   project field at all, so it cannot touch models; and its one precondition —
   the project describes no connection — is evaluated by the server on the
   stored document at request time, not by the client on what it loaded. The
   race problem 5 warns about (editor B configures the project; editor A's
   stale page then stores a key typed for a different endpoint, which for an
   OpenAI-compatible entry means a bearer token sent to B's `base_url`) returns
   `409` with a message telling the user to reload. This is option 1 of the
   acceptance criteria, applied where the design needs it.

What is left is last-write-wins between two **complete, valid** configurations
saved from two tabs — which replaces one configuration with another rather than
invalidating either, and is the behaviour of every other field on this page.
Out of scope, and stated rather than hidden.

---

## 7. Test strategy

### Go — `project_llm_credential_test.go`

Happy path and the gate:

- `200` on a project that describes no connection; the value lands under
  `llm-credentials` for `default` and `blurb-llm-credentials` for `blurb`
  (asserted through a recording stub, keyed by `(projectID, key)`).
- **Invariant 4** — `GET …/llm/config` after the write still reports
  `seeded: true`, `providers: []`, `layer_models: {}`, `version: 0`. The seed
  is not stood down by a save that does not write it.
- **The gate** — `GET /projects/{id}` after the write still reports
  `llm_config_required: true`, and `LLMConfigured()` is false.
- **Invariant 3** — `409` on a **legacy** project (`llm.provider` set,
  `llm_providers` empty), *and* the stub recorded **no** `Set`. This is the
  mis-pairing case: the mirror and the key must never name different
  endpoints.
- `409` on a project with stored `llm_providers`, with no `Set`.

Failure and edge cases:

- `400` for a non-reserved id (`deepinfra`), for an id `ValidateProviderID`
  refuses (`Default`, `a/b`, empty, over-long), and for `{"value": ""}` and
  malformed JSON — each with no `Set`.
- `404` for an unknown project.
- `403` in managed mode (`managedai` enabled), with no `Set`.
- `500` when the secret provider fails, and the response body does not contain
  the value.
- A route-level test that the path is mounted under `admin`, and that it is not
  mounted at all when `secretProvider` is nil.

### Go — `project_llm_layers_test.go` (Part B)

- **Invariant 1, on a fixture that actually has stored rows.** A configured
  project with `llm_providers: [default:bedrock]` and
  `layer_models: {default: …opus, exploration: …opus}`; a providers-only `PUT`
  repointing `default` to `ollama` → `400`, the message naming `default` and
  both layers, and the **stored** project unchanged: still `bedrock`, still
  `configured: true`, still the model it had.
- The same write **with** `layer_models` → `200`.
- A providers-only repoint of an entry **no row names** → `200`.
- A providers-only write that adds an entry, or changes only a `region` →
  `200` (no false refusal).
- A providers-only write on a project with **no stored rows** → `200`. This is
  the state Part A's flow lives in and the one the issue measured; the guard
  must not close it.
- An `endpoint_id` appearing on an in-use entry → `400`; appearing on an entry
  whose row carries its **own** `endpoint_id` → `200`.
- A legacy `llm` / `blurb_llm` write that repoints → still `200` and still
  moves the rows' models (the existing
  `TestUpdate_ALegacy…ProviderChangeMovesEveryLayerOnThatEntry` tests must
  keep passing; the guard is not on that branch).

### UI — `useLLMConfig.test.tsx`

- Fresh project (`providers: []`, `seeded: true`): `storableCredentialIds` is
  empty with no key typed, `['default']` once one is;
  `setLLMProviderCredential` is called with `('p1', 'default', 'the-key')`;
  `updateProject` is **never** called; `seeded`, `configured`, `savedIds` and
  `savedEntries` are unchanged; `secrets` is refreshed; the typed key is
  **kept** in the form.
- A `403` on the secret-metadata refresh does not fail the credential save
  (the badge is admin-only; the save is not).
- A rejected credential write (`409`, `500`) returns `false`, keeps the key in
  the form so it can be retried, and surfaces the server's message.
- **Invariant 3** — a *seeded legacy* project (`providers: [default:bedrock]`,
  `seeded: true`): `storableCredentialIds` is empty even with a key typed.
- A configured project: `storableCredentialIds` is empty.
- A fresh project with a key typed on a **secondary** new entry only:
  `storableCredentialIds` is empty — a derived key the user can still rename
  is not written early.
- **Invariant 1** — a fixture with stored rows: repointing the default entry
  clears the rows' models, `validationError` asks for a model and
  `validationTab` is `'models'`, so the save is blocked until one is
  re-chosen; once it is, `save()` sends both halves in one `updateProject`.
- **Invariant 2** — a fixture whose **entry** carries
  `{max_input_tokens: '8192', wire_override: 'openai-compat'}` with stored
  rows: `saveCredentials` is unavailable there, and the combined save sends
  both keys on the **rows** and neither on the entry.
- `validationTab` is `'providers'` for the entry-side messages and `'models'`
  for the row-side ones.

### UI — `SettingsLLMSaveControls.test.tsx` (new)

- Fresh project, Providers tab: **Save credentials** appears once a key is
  typed, writes the secret, and **Credentials saved** then shows beside a line
  saying the connection itself is not stored yet.
- The combined control is present and blocked, with an alert naming the
  **Models** tab and a button that switches to it.
- A configured project: no **Save credentials** control anywhere.
- **Problem 6** — client validation passes with a reasoning default, the
  combined save is enabled, `updateProject` rejects with
  `layer_models[default]: reasoning-class models are too slow for this layer`,
  and **Save credentials** is still offered, so the credential can still be
  stored. The control's availability does not depend on the combined save's.
- Each control's accessible name says what it writes.

### Not covered by tests, stated

`POST /projects/{id}/discover` refusing an unconfigured project is covered by
the existing `TestStartRun_RefusesAnUnconfiguredProjectAndNamesSettings`; the
new tests assert that the credential write leaves `LLMConfigured()` false and
`llm_config_required` true, which is the fact that test keys on, rather than
re-running a whole run start.

---

## 8. Risks

| Risk | Mitigation |
|---|---|
| **Part B refuses a providers-only write that is fine today.** The predicate is deliberately narrow (provider slug, entry `endpoint_id`), the condition requires *stored* rows naming that entry, and a write carrying both halves is never judged. Three explicit no-false-refusal tests. The blast radius is API clients, since this dashboard always sends both halves. |
| **Conflict with the open PR #603** in `LLMProvidersPanel.tsx:282` and `useLLMConfig.ts:239`. #603 should land first; otherwise rebase and keep its wording. Called out on the PR. |
| **A reviewer reads "the tab still cannot save its connection" as the issue unfixed.** §3 states the line and why, and §9 records the follow-up. The acceptance criteria ask for the credential. |
| **A new route is new API surface.** One method, one precondition, reserved ids only, refusing in every other state — and the precondition is the thing problem 5 says a client cannot evaluate. Documented in `api.md`. |
| **"Credentials saved" beside an unsaved connection reads oddly.** The panel says so explicitly next to the badge, and the save control's description does too. |
| **A repeat press of Save credentials re-upserts the same value.** An idempotent write by value. Deliberately no change-tracking state, which would mean a second copy of the credential in memory to compare against. |
| **The `blurb` reserved id is in scope but unreachable from this screen** — if the server describes a `blurb` entry, the gate is shut by definition. Kept in the server's rule because the key is fixed and the rule is about keys, and tested; the client only ever sends `default`. |

---

## 9. Out of scope, and what follows

- **Saving the connection separately** (provider, region, base URL from the
  Providers tab alone). The narrower fix is what the acceptance criteria ask
  for. If it is wanted, the shape is in §3: a providers-**and**-credential
  write behind the same server precondition Part A adds. A follow-up issue will
  be opened rather than a `TODO` left in the code (Rule 3).
- **A general revision precondition on `PUT /projects/{id}`.** §6 explains why
  the narrower guards close this issue's concurrency hole; a revision field is
  its own piece of work.
- **Last-write-wins between two complete configurations** saved from two tabs.
  Stated in §6.
- **Mirroring server-only validation rules client-side.** §3.
- **The wizard surfaces** (`ProvidersPanel variant="wizard"`, `projects/new`).
  One screen, both halves, one save — the affordance is not broken there.

---

## 10. Acceptance criteria → where each is met

| Criterion | Where |
|---|---|
| A credential entered on the Providers tab persists from that tab, no model anywhere | Part A + C |
| After a reload the card shows **Credentials saved**, key under `llm-credentials` | Part A; UI + Go tests |
| Project stays `llm_config_version: 0`, behind the gate, `discover` still refuses | Part A writes no project field; Go tests |
| The Models tab still saves the whole configuration in one request | unchanged `save()` |
| A repoint on a project with stored rows cannot be persisted without the rows | Part B (server) + `editEntries` (client); Go test on a stored-rows fixture |
| An entry's `wire_override` / token caps survive any save the page can perform | Part A writes nothing; `materialiseEntrySettings` + the combined save; UI test |
| A legacy project never ends with `project.llm` and `llm-credentials` on different endpoints | Part A's `409` on a legacy project; Go test asserting no write |
| A legacy project's seeded model is not stood down | Part A writes no project field; Go test on `GET …/llm/config` |
| Each control is named for what it writes; none that cannot write its tab | Part C |
| A blocked save says which tab and what is needed | `validationTab` + `LLMSaveBlockedAlert` |
| A server-only validation rule never strands the credential | Part C: the credential control is gated on stored state, never on the combined save |
| Concurrency, decided explicitly | §6 — option 2, with option 1 for the new write |

---

**This is a PLAN for review. No implementation is included in this PR; the
build follows after approval.**

Closes #604

— Co-coded with Jale 🤖
