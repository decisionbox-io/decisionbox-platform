# Feedback on a finding should be per reader, not one shared record per finding

Implementation plan for #606.

> **Revised after review.** Three things changed on Can Abacigil's direction:
> no-auth and `anonymous` are **one user, not a special case** — so a one-time
> backfill stamps the no-auth subject onto unattributed rows and every lookup is
> then plain equality (§2.1); **no `FEEDBACK_MIN_ROLE`** (§2.2); and
> **`read_marks` moves to `viewer` in this same PR** rather than a follow-up
> issue, since it is the same feedback/UX concern (§2.2, §3).

---

## 1. The problem, restated against the code

A rating on a finding is stored as **one row for the whole project**. Three
things make that so, and the third is the one that is easy to miss:

1. `services/api/database/feedback_repo.go:26` — `Upsert` filters on
   `{discovery_id, target_type, target_id}` and `$set`s the rating. No caller
   identity is in the key, so the second reader's thumb overwrites the first's,
   comment included.

2. `services/api/internal/handler/feedback.go:22` — `Submit` builds the record
   from the request body alone; it never reads the principal. `List` returns
   every row for the run with nothing to say whose it is.

3. `services/api/database/init.go:216-224` — **a `unique` index on
   `{discovery_id, target_type, target_id}`.** This is the part that makes the
   shared record a hard constraint rather than a repository convention, and it
   is why adding `user_id` to the key is a migration and not just a code change.
   Verified against `mongo:7.0`: with that index still in place, a second
   reader's insert is rejected with `E11000`, *even after* a four-field unique
   index has been added. If the release ships without dropping it, the feature
   fails closed on every existing deployment and the symptom is a 500 on the
   second person who clicks a thumb.

And the roles, `services/api/internal/server/server.go:317-320`:

```go
mux.HandleFunc("POST /api/v1/discoveries/{runId}/feedback",   withRole(member, feedback.Submit))
mux.HandleFunc("GET /api/v1/discoveries/{runId}/feedback",    withRole(viewer, feedback.List))
mux.HandleFunc("DELETE /api/v1/feedback/{id}",                withRole(admin,  feedback.Delete))
```

So: a viewer — which is what most business readers are — cannot rate anything,
and nobody can withdraw their own rating, because the only `DELETE` is an admin
deleting the single shared row by its `_id`. The same `member` floor sits on
`read_marks` (`server.go:360-361`), so a viewer cannot mark a finding read
either; both are in scope here (§2.2).

There is a fourth consequence the issue does not list, and it is a privacy one:
`List` returns **every** row verbatim. Today that leaks nothing, because there
is only ever one row and no author. The moment rows are per reader, the same
endpoint would hand every viewer every colleague's rating and free-text
comment. The response shape has to change anyway, so it changes to one that
cannot leak.

---

## 2. Approach

Key the record by `{discovery_id, target_type, target_id, user_id}`, and make
the API speak **aggregates plus "mine"** instead of raw rows.

`read_marks` is the in-repo precedent and the shape to copy:
`services/api/database/read_mark_repo.go` keys on
`(project_id, user_id, target_type, target_id)`, upserts on that key, and
deletes **by key, not by row id** (`ReadMarkRepository.Delete`, line 51); its
handler (`services/api/internal/handler/reads.go`) resolves the caller with the
package-level `userID(r)` helper (`lists.go:44`) and answers `401` when there
isn't one. `ask_sessions` is the precedent for putting ownership *in the lookup
key* rather than in a check a caller is expected to remember
(`ask_session_repo.go:41`, `sessionFilter`).

### 2.1 Existing rows: one backfill, then no special cases

Pre-#606 rows have no `user_id` at all. Rather than teach every read and write
what an absent owner means, **a one-time startup backfill stamps
`goauth.AnonymousSubject` ("anonymous") onto every row that lacks one**, and
from then on every lookup is plain equality on `user_id`. No widened filters, no
`$ifNull`, no branch on who the caller is.

This is what the codebase already says that subject means —
`libs/go-common/auth/noauth.go:8-16`, verbatim:

> `AnonymousSubject` is the principal subject `NoAuthProvider` issues. It is a
> real owner id, not a placeholder for "nobody": with authentication off every
> caller is this same person, so per-user data written by a NoAuth deployment
> belongs to it. […] Rows written before a deployment turned authentication on
> carry this subject and no real owner.

The backfill makes the data match that definition instead of leaving the
repository to infer it. Both worlds then fall out of one rule:

- **Authentication off** (the default community deployment): the caller *is*
  `anonymous`, so every rating already cast is theirs. Thumbs stay filled across
  the upgrade, and a re-vote updates the row in place instead of adding a second
  one. One user, treated as one user.
- **Authentication on**: no real principal has the sub `anonymous`, so those
  rows are nobody's `mine` — readable, counted in the totals, deletable by an
  admin. Which is exactly the migration rule the issue asks for, now with no
  code to get wrong.

Ordering inside the migration is backfill → drop the legacy index → create the
new one (§5.1). The backfill cannot create a duplicate: two rows for one target
could not exist before, because the old unique index forbade it, so stamping
them all with one subject collides with nothing. If a hand-edited deployment
somehow held one, the new unique index would fail to build and startup would
stop with that error — the right direction to fail, rather than silently
dropping a row.

### 2.2 Role floors

```go
POST   /api/v1/discoveries/{runId}/feedback   viewer   (was member)
GET    /api/v1/discoveries/{runId}/feedback   viewer   (unchanged)
DELETE /api/v1/discoveries/{runId}/feedback   viewer   (new — withdraw mine)
DELETE /api/v1/feedback/{id}                  admin    (unchanged — delete anyone's)

POST   /api/v1/projects/{id}/reads            viewer   (was member)
DELETE /api/v1/projects/{id}/reads            viewer   (was member)
GET    /api/v1/projects/{id}/reads            viewer   (unchanged)
```

`viewer` for the writes, for the reason already written into the route table
next to the Ask session routes (`server.go:331-341`): the handler scopes on a
key that carries the owner, so the tier gate only has to admit someone who could
own the thing. A rating is the reader's own opinion and a read mark is the
reader's own place in a list — neither is project configuration.

`read_marks` needs **nothing but the two route floors**: it is already keyed
`(project_id, user_id, target_type, target_id)` with a unique index
(`init.go:297-304`), its handlers already resolve `userID(r)` and already answer
`401` without a principal (`reads.go:24,62,93`). A viewer admitted by the route
can still only touch its own marks, because the key says so.

No `FEEDBACK_MIN_ROLE` — settled on review. It would be the only per-route role
knob in a table of nearly a hundred routes and dead config in every deployment.

Two feedback delete routes rather than one role-dependent route, because that is
what the issue describes ("Today's admin-only DELETE stays correct for the
second case") and it keeps every authority decision in the route table: no
handler has to inspect the caller's tier, and `libs/go-common/auth` needs no new
exported role check.

### 2.3 What `GET` returns

One entry per rated target, not one per row:

```json
{"data": [
  {"discovery_id": "disc-1", "target_type": "insight", "target_id": "churn-1",
   "mine": {"id": "...", "rating": "like", "comment": "", "created_at": "..."},
   "likes": 8, "dislikes": 1}
]}
```

`mine` is `null` — present and null, never absent — when the caller has not
rated that target, so a client can tell "no vote" from "field I don't
understand". Nobody else's row, and therefore nobody else's comment, is ever in
the response. The agent is unaffected: it reads Mongo directly, not this
endpoint, and still sees every comment (§6).

`POST` and the new `DELETE` return **the same entry** for the target they
touched, so a card updates its own totals from the write's response instead of
refetching the run's whole feedback list. Without that, a thumb click leaves the
displayed count stale until reload — i.e. the surface the issue exists for would
still be lying, just differently.

The read is one aggregation, verified against `mongo:7.0`:

```go
mongo.Pipeline{
  {{Key: "$match", Value: match}},                     // {discovery_id} or + target
  {{Key: "$group", Value: bson.M{
     "_id": bson.D{{Key: "target_type", Value: "$target_type"},
                   {Key: "target_id",   Value: "$target_id"}},
     "discovery_id": bson.M{"$first": "$discovery_id"},
     "likes":    bson.M{"$sum": ratingCount(models.RatingLike)},
     "dislikes": bson.M{"$sum": ratingCount(models.RatingDislike)},
     "mine": bson.M{"$push": bson.M{"$cond": bson.A{
        bson.M{"$eq": bson.A{"$user_id", userID}}, "$$ROOT", "$$REMOVE"}}},
  }}},
  {{Key: "$set", Value: bson.M{"mine": bson.M{"$arrayElemAt": bson.A{"$mine", 0}}}}},
}
```

`$$REMOVE` inside `$push` omits non-matching rows, so `mine` is a 0-or-1 element
array and `$arrayElemAt` flattens it to a document or nothing — which decodes
straight into a `*models.Feedback` that is `nil` when the caller has no row.
After §2.1's backfill the ownership test is a plain `$eq` in both the read and
the write, so the two cannot disagree. `mongo.Pipeline` + `$group` + `$$ROOT` is
already the house idiom (`run_repo.go:432`, `database.go:425`,
`schema_index_runs.go:91`). `$match` rides the existing `{discovery_id: 1}`
index, so the read needs no new index.

---

## 3. Files to change

### API — Go

| File | Change |
|---|---|
| `services/api/models/feedback.go` | `Feedback` gains `UserID string` (`bson:"user_id" json:"user_id"` — no `omitempty`: after the backfill no row has an absent owner, and a row that somehow did is not the same thing as one owned by `""`). New `TargetFeedback` type (`discovery_id`, `target_type`, `target_id`, `mine *Feedback`, `likes`, `dislikes`). New constants `RatingLike`/`RatingDislike` and `TargetTypeExplorationStep`, and `IsValidFeedbackRating` / `IsValidFeedbackTargetType` — the three target-type literals and the two ratings are currently inline in the handler and would otherwise be duplicated into the new withdraw path (Rule 2). `models.IsValidTargetType` (`bookmark.go:12`) is **not** reused: it must not start accepting `exploration_step`, which bookmarks and read marks don't have. |
| `services/api/database/feedback_repo.go` | `Upsert` keys on four fields and returns `*models.TargetFeedback`; one duplicate-key retry (§5.4). New `ListByDiscovery(ctx, discoveryID, userID)` and `DeleteMine(ctx, discoveryID, userID, targetType, targetID)`, both on the §2.3 pipeline via a shared private `aggregate(ctx, match, userID)`. `Delete(ctx, id)` unchanged. |
| `services/api/database/interfaces.go:134-139` | `FeedbackRepo` tracks the new signatures. Signatures **change** rather than gaining optional arguments, so the compiler enumerates every caller — the approach PR #426 used for the same class of change. |
| `services/api/database/init.go` | Feedback index set becomes unique on `{discovery_id, target_type, target_id, user_id}`, explicitly named `uq_feedback_target_user` (the `uq_run_step` convention, so a future change can address it). Plus the backfill and the index drop — §5.1. |
| `services/api/internal/handler/feedback.go` | `Submit` resolves `userID(r)` → `401` when absent, stamps it on the record, validates via the new model helpers, returns the `TargetFeedback`. `List` passes the caller through. New `Withdraw` (the `reads.MarkUnread` shape: `{target_type, target_id}` JSON body, delete by key, return the refreshed `TargetFeedback`). `Delete` unchanged. |
| `services/api/internal/server/server.go:317-320` | The four feedback routes of §2.2, with the rationale as a comment in the house style. |
| `services/api/internal/server/server.go:360-361` | `POST` and `DELETE /api/v1/projects/{id}/reads` move `member` → `viewer`. The only change read marks need; see §2.2. |

### Agent — Go

| File | Change |
|---|---|
| `services/agent/internal/discovery/orchestrator.go:4179` | `buildFeedbackSummaries` aggregates per target — §6. |
| `services/agent/internal/models/context.go:132` | `FeedbackSummary` gains `Likes`/`Dislikes`. |
| `services/agent/internal/discovery/orchestrator.go:3933-3963` | The two prompt sections render the split. |

`services/agent/internal/database/feedback_repo.go` needs **no** change:
`FeedbackEntry` does not project `user_id` and does not need to — the unique
index guarantees one row per (target, reader), so a row is a reader.

### Dashboard

| File | Change |
|---|---|
| `ui/dashboard/src/lib/api.ts:1389` | `Feedback` gains `user_id`; new `TargetFeedback` interface; `listFeedback` → `TargetFeedback[]`, `submitFeedback` → `TargetFeedback`; new `withdrawFeedback(discoveryId, {target_type, target_id})`. `deleteFeedback` is **removed** — once the component withdraws by target, nothing in the dashboard calls it, and the admin route it wrapped has no dashboard UI (Rule 6). |
| `ui/dashboard/src/components/common/FeedbackButtons.tsx` | Prop becomes `TargetFeedback \| null`. Filled thumb from `feedback.mine?.rating` — **not** from the target's rating, which is the bug. Totals beside each thumb when non-zero. Clicking your own rating withdraws it. Tooltips distinguish "Useful (8)" from "You marked this useful — click to undo". |
| `.../discoveries/[runId]/page.tsx:37,64-68,119` | `Record<string, TargetFeedback>`; the map builder and `handleFeedbackUpdate` are otherwise unchanged — the key is still `${target_type}:${target_id}`. |
| `.../projects/[id]/insights/page.tsx:49,71-77` and `.../recommendations/page.tsx:31,51-55` | Same, and their key is `${target_type}:${target_id}:${discovery_id}` — which is why `TargetFeedback` carries `discovery_id` (`$first` in the pipeline) rather than leaving the client to thread it. |
| `.../discoveries/[runId]/insights/[insightId]/page.tsx:89-92` and `.../recommendations/[recommendationId]/page.tsx:70-73` | The `find` by `target_type`/`target_id` works unchanged against the new entries; the state type becomes `TargetFeedback \| null`. |

No dashboard change is needed for the read-marks floor: `useReadSet` already
calls the same three endpoints, which now simply admit a viewer.

### Docs — Rule 4

| File | Change |
|---|---|
| `docs/reference/api.md:1095-1147` | Rewrite the Feedback section: `POST` is `viewer` and upserts per reader; the "one rating per (discovery, target_type, target_id)" line is now wrong and becomes the four-field key; `GET`'s response documented with `mine`/`likes`/`dislikes`; the new `DELETE` documented beside the admin one, with who may call which. |
| `docs/reference/api.md:1398-1420` | Read Marks: say the routes are open to any `viewer` and why (the key carries the owner). The section currently states no role at all. |
| `docs/reference/data-models.md:391-404` | `user_id` row, and what it means on a row that predates the field. |
| `docs/reference/prompt-variables.md:88-92`, `docs/concepts/prompts.md:60` | The sample `{{PREVIOUS_CONTEXT}}` renderings gain the counts. |
| `docs/getting-started/first-discovery.md:143-149` | "Use the thumbs…" — say the rating is yours, that clicking again withdraws it, and that the counts are everyone's. |
| `CHANGELOG.md` | An `[Unreleased] / ### Changed` entry in the house prose style: the key change, the list-response change as a **breaking** API change, the new role floors on both feedback and read marks, the withdraw route, and the backfill of §2.1. |

`docs/concepts/architecture.md` and `docs/concepts/discovery-lifecycle.md`
mention feedback only as a collection and a pipeline step — still accurate, no
change. Nothing in `docs/` or `CHANGELOG.md` may name the plan file:
`scripts/lint-docs.sh` fails the build on a `PLAN-*.md` reference, among its
other forbidden tokens, and `make lint-docs` is part of `make lint`.

---

## 4. Phases

**Phase 1 — model + repository + migration.** `models/feedback.go`,
`feedback_repo.go`, `interfaces.go`, `init.go`. Integration tests first, since
the backfill and the index drop are the parts no unit test can verify.

**Phase 2 — handlers + routes.** `feedback.go`, the feedback and read-marks
route floors in `server.go`, the rewritten `mockFeedbackRepo`, the handler unit
tests and the role-floor integration test.

**Phase 3 — agent context.** `buildFeedbackSummaries` and the two prompt
sections, with `feedback_summaries_test.go` extended.

**Phase 4 — dashboard.** `api.ts`, `FeedbackButtons.tsx`, the five pages,
`api.test.ts`, the new `FeedbackButtons.test.tsx`.

**Phase 5 — docs + CHANGELOG**, then the full local gate (§8).

Each phase is its own commit. Phases 1–2 are the issue; 3 is a direct
consequence of 1 (the agent's view of the collection changes shape under it); 4
is the surface the issue exists for.

---

## 5. Data, schema and migration

All three steps below live in one place — the `feedback` entry of the
`InitDatabase` migration — and all three are idempotent, because a deployment
can upgrade from any older version at any time. None of them is ever removed
from the tree.

### 5.1 The migration, in order

**(a) Backfill the owner.**
`UpdateMany({user_id: {$exists: false}}, {$set: {user_id: goauth.AnonymousSubject}})`.
After the first boot this matches nothing. It is a collection scan of
`feedback` once per startup, which is cheap at any plausible size and happens
off the request path; the alternative — a sentinel document recording that the
migration ran — is more state to keep honest than the scan costs.

**(b) Drop the legacy unique index.** `InitDatabase` (`init.go:478`) only ever
calls `CreateMany`; it has no way to remove an index a previous release created,
and §1 showed that leaving this one in place breaks the feature **closed**.

Add a `DropIndexKeys []bson.D` field to the `schema` table's anonymous struct
(`init.go:22`), populated for `feedback` alone with the legacy triple, and have
the `InitDatabase` loop drop matching indexes before `CreateMany` for that
collection. The drop matches on the **key pattern, not the name**: the legacy
index was created without `SetName`, so its name is Mongo's auto-generated
`discovery_id_1_target_type_1_target_id_1` — deterministic, but matching the key
also covers a hand-created equivalent, and the cost is one
`Indexes().ListSpecifications` per collection per boot. `IndexNotFound` and a
missing namespace are ignored (fresh deployment); a real failure surfaces from
the `CreateMany` that follows, which is the operation that has to succeed. This
is the `LLMModelWindowRepository.EnsureIndexes` pattern
(`services/agent/internal/database/llm_model_window_repo.go:54`), made
declarative because the schema table already owns these indexes.

**(c) Create `uq_feedback_target_user`** — unique on the four fields.

Verified end to end against `mongo:7.0`: legacy index present, four-field index
added, second reader rejected `E11000`; drop by key pattern; second reader now
accepted, and the same reader's duplicate still rejected.

### 5.2 Documents

Every row carries `user_id` after (a) — old rows as `anonymous`, new rows as the
caller's subject. There is no "absent owner" state left for a reader or a writer
to interpret.

One honest residue: on a deployment that ran **with** authentication on, a
pre-#606 row and the row of the reader who originally cast it are two rows, so
that one human can count twice in the totals once they re-vote. Nothing anywhere
would let us do better — the old schema did not record who voted. It is the
trade the issue chose, and it goes in the CHANGELOG. The no-auth case, which is
the common one, does not have this problem (§2.1).

### 5.3 Project deletion

`database.go:373-377` cascades feedback by `discovery_id` with `DeleteMany`.
Unchanged and still correct with several rows per target;
`projects_delete_integration_test.go:107` seeds one row per discovery and
counts, so it keeps passing. A second row for the same target gets added to that
seed so the cascade is exercised against the new shape.

### 5.4 Concurrency

An upsert against a unique index can lose a race and return `E11000` — two tabs,
or a double-clicked thumb. The existing code has the same exposure and answers
it with a 500. The new `Upsert` retries the `UpdateOne` **once** on a
duplicate-key write error: by then the row exists, so the retry matches and
updates. One retry, not a loop — a second failure is a real problem and should
be reported as one.

---

## 6. Agent impact — not optional

`buildFeedbackSummaries` (`orchestrator.go:4179`) emits **one summary per row**.
With rows per reader that is wrong in three ways at once:

- the same finding is listed repeatedly in `### User Feedback — Liked Insights (MONITOR)`;
- a finding two readers disagree about appears in **both** that section and
  `### User Feedback — Disliked Insights (AVOID)`, which is a contradictory
  instruction to the model;
- `feedbackSummaries` has no cap (unlike insights at 30 and recommendations at
  15, `orchestrator.go:4164-4170`), so the prompt would grow with the number of
  readers.

Fix: aggregate per `(discovery_id, target_type, target_id)` inside
`buildFeedbackSummaries` and emit one summary per target, carrying `Likes` and
`Dislikes`. The name resolution (id key and legacy index key, from PR #528)
stays exactly as it is.

- `Rating` is `dislike` when `dislikes > likes`, else `like`. A tie reads as
  `like`/MONITOR deliberately: AVOID tells the run to suppress a line of
  enquiry, which is the lossy direction, and a 1–1 split is not a mandate to
  drop anything.
- `Comment` keeps the dislike comments (deduplicated, in row order) — those are
  the ones the prompt actually renders and the ones that carry the reason.
- The rendered lines become e.g. `- **Name** — marked not useful by 3 of 4
  readers — user comment: "…"` and `- **Name** — 8 of 9 readers found this
  useful`. Without the counts the model is told "AVOID" just as firmly for 1-of-9
  as for 9-of-9, which is a loss of signal the aggregation would otherwise
  silently cause.

**No cap is added.** Aggregation restores the pre-change invariant — one entry
per target — so the summary count is bounded by targets across recent
discoveries exactly as it was. Adding a cap would be solving a problem the fix
has already removed.

---

## 7. Test strategy

### 7.1 `services/api/database/feedback_integration_test.go` (new, `//go:build integration`)

Real Mongo via the package's existing testcontainer (`integration_test.go`
`TestMain` boots `mongo:7.0` and runs `InitDatabase`), using `testDB` like
`bookmark_integration_test.go`. This is where the schema claims get proved.

- Two readers rate the same target → two rows, both ratings intact. **Fails
  against today's schema**, which is the point.
- The same reader rates twice → one row, rating and comment replaced.
- The unique index exists and rejects a hand-inserted duplicate of
  `(discovery, target_type, target_id, user_id)`.
- **Migration**, on a scratch collection so it cannot be disturbed by the
  package's other tests and cannot disturb them: seed a row with no `user_id`
  and the legacy unique index exactly as the old `init.go` created it, run the
  migration, then assert the row now carries `anonymous`, the legacy index is
  gone, `uq_feedback_target_user` is present, and two readers can both rate.
  Re-run the migration and assert it changes nothing (idempotence). Plus a
  second, smaller assertion that `InitDatabase` leaves the real `feedback`
  collection in that state.
- Backfilled rows: counted in `likes`/`dislikes`; `mine: nil` for a real
  principal; `mine` for the `anonymous` caller, whose re-vote updates that row
  in place rather than adding a second.
- `ListByDiscovery`: totals across readers; `mine` is the caller's row and no
  other; a target only *others* rated comes back with `mine: nil` and non-zero
  totals; another discovery's rows excluded; an unrated target absent entirely;
  the caller's own comment present and **no other reader's comment anywhere in
  the result**.
- `DeleteMine`: removes only the caller's row, totals drop by exactly one, other
  readers' rows survive; idempotent when the caller had no row (returns the
  unchanged aggregate, no error); returns a zero-valued entry when the target
  now has no rows at all.
- `Delete(id)`: deletes another reader's row; invalid ObjectID → error.
- Races: N goroutines upserting as the **same** reader on one target → exactly
  one row and no error (this is what pins the §5.4 retry — it fails without it);
  N goroutines as **different** readers → N rows.

### 7.2 `services/api/internal/handler/feedback_test.go` + `mock_test.go`

`mockFeedbackRepo` (`mock_test.go:859`) is rewritten to apply the real
four-field key and to compute the aggregates — the `mockAskSessionRepo` standard
(`search_test.go:112`: "a handler test that passes here would pass against
Mongo"). The existing 400-path tests get a principal attached via the package's
`newAuthedRequest` (`lists_test.go:20`) / `asCaller` (`search_test.go:108`),
since without one they would now land on the `401` before reaching validation.

- `Submit`: `401` with no principal and with a principal whose `Sub` is empty;
  the six existing 400 cases still 400; two readers' votes coexist and neither
  overwrites the other; the same reader re-voting replaces; the response carries
  `mine` **and** the totals; repo error → 500.
- `List`: `mine` is the caller's; totals include everyone; another reader's
  comment never appears in the body; `401` with no principal; repo error → 500.
- `Withdraw`: removes only the caller's; `401` with no principal; `400` on an
  empty `target_id`, an unknown `target_type` and an unparseable body;
  idempotent with no row; the returned totals reflect the removal.
- `Delete`: unchanged behaviour, including deleting a row that belongs to
  someone else (that is the admin case).

### 7.3 Role floors — `services/api/internal/server/` (new integration test)

The floors are middleware, so no handler test can see them. The package already
boots a real server against a real Mongo
(`route_groups_http_integration_test.go`), but with `NoAuthProvider`, which
makes every caller an admin and so cannot exercise a `viewer`. A test-local
`auth.Provider` that injects `&auth.UserPrincipal{Sub: "v-1", Roles: ["viewer"]}`
fixes that, and then the assertions are the issue in one place:

- As a **viewer**: `POST` and `DELETE /api/v1/discoveries/{runId}/feedback`, and
  `POST`/`DELETE /api/v1/projects/{id}/reads`, are **not** `403`. Each of these
  is `403` today, which is the whole complaint.
- As a **viewer**: `DELETE /api/v1/feedback/{id}` **is** `403` — the admin floor
  has to stay put, or the second half of the issue's delete rule is gone.
- With **no principal**: `401`, not `403`.

### 7.4 `services/agent/internal/discovery/feedback_summaries_test.go` (extend)

- Five rows from five readers on one target → **one** summary with
  `likes`/`dislikes` set.
- A target with 1 like and 1 dislike appears **once**, not in both prompt
  sections (regression test for the contradictory-instruction bug).
- 1 like + 3 dislikes → `dislike`; 8 likes + 1 dislike → `like`; 1–1 → `like`.
- Dislike comments are carried and deduplicated; a like-only target carries none.
- The existing id-keyed and legacy-index-keyed name resolution still passes
  (PR #528's cases, unchanged).
- `renderPreviousContext`-level assertions that the rendered lines carry the
  counts and that a disagreed-about finding is rendered in exactly one section.

### 7.5 Dashboard

`ui/dashboard/src/__tests__/api.test.ts` — the three feedback describes updated
for the new shapes, `withdrawFeedback` added (method, URL, body), and the
`deleteFeedback` describe removed with the method.

`ui/dashboard/src/__tests__/FeedbackButtons.test.tsx` (new, following
`BookmarkButton.test.tsx`):

- **Neither thumb is filled when only other readers have voted** (`mine: null`,
  `likes: 8`) — the precise bug #606 describes, from the UI side.
- The up thumb is filled and the counts shown when `mine.rating === 'like'`.
- Clicking your own rating calls `withdrawFeedback` with the right target and
  clears the fill from the response.
- Clicking the other thumb submits a replacement, not a withdrawal.
- Dislike opens the comment field and submits the comment with the vote.
- Totals re-render from the write's response without a refetch.
- Counts are hidden at zero.

---

## 8. Local gate before the PR

`make build`, `make test-go`, `make lint-go` (after
`export PATH=$PATH:$(go env GOPATH)/bin`), `make test-ui`, `make lint-ui`,
`make lint-docs`, and — because the migration, the key and the role floors are
the whole change — `cd services/api && go test -tags=integration -count=1
./database/ ./internal/handler/ ./internal/server/` against real Mongo. Anything
not run gets said plainly on the PR.

---

## 9. Risks

| Risk | Handling |
|---|---|
| **The legacy unique index survives the upgrade** → the feature fails closed, 500 on the second reader. The single biggest risk. | §5.1(b), pinned by the migration integration test, which fails if the drop is wrong. |
| **The backfill doesn't run, or runs twice.** | One `UpdateMany` with an `$exists: false` filter: a second run matches nothing. Idempotence is asserted, not assumed (§7.1). |
| **Breaking change to `GET …/feedback`'s response.** | Every consumer in this repo is the five dashboard pages listed in §3 and they move in the same PR; the shape is documented in `api.md` and called out as breaking in the CHANGELOG. Any client outside this repo has to move with it — there is no way to deliver per-reader data through a shape that has no reader in it. |
| A reader's comment leaking to other readers. | The aggregate never carries another row; asserted by a test in both §7.1 and §7.2 rather than left to inspection. |
| **`viewer` can now write** — to feedback and to read marks. | Each writes only a row keyed to itself and can delete only a row keyed to itself; no project state is reachable from either. Pinned by §7.3, including that the admin-only delete stays `403` for a viewer. |
| Double-counting one human on an upgraded authenticated deployment. | Unavoidable from the old data (§5.2); documented. |
| Upsert race → `E11000` 500 on a double-click. | §5.4 retry, pinned by a concurrency test. |
| Agent prompt regressions from the aggregation. | §7.4, including the "appears in exactly one section" case. |

---

## 10. Alternatives considered

**Leave pre-#606 rows unattributed and widen the filter for the no-auth
caller.** The first draft of this plan. It kept the `anonymous` subject out of
old rows at the cost of a `{$in: [sub, null]}` filter and an `$ifNull` branch in
the aggregation — ownership spelled two ways, in two places, that have to agree
forever. Rejected on review: no-auth and `anonymous` are one user, so the
simpler and truer move is to write that owner down once and compare with `$eq`
everywhere after.

**Leave them unattributed with no widening at all.** Simplest code, but then the
no-auth deployment — the default — is not treated as one user: every rating
already cast stops reading as the caller's on upgrade, and re-clicking writes a
second row, counting one human twice. Rejected.

**Put the backfill in `services/api/internal/backfill/`.** That package is
operator-invoked subcommands (`RunBackfillEmbeddings(args []string)`), not
startup migration. A migration the feature's correctness depends on cannot wait
for someone to remember to run a command. It goes in `InitDatabase` beside the
index change it belongs with.

**Keep `Feedback[]` and add a second aggregate endpoint.** Two round trips per
page, two shapes to keep in step, and the raw listing would hand every viewer
every colleague's rating and comment. Rejected.

**Fetch the run's rows and aggregate in Go.** Simpler to read, but it
materialises every reader's comment in the API process on every page load to
throw almost all of it away. The pipeline is the same amount of code and the
house already uses `mongo.Pipeline`. Rejected.

**One `DELETE /api/v1/feedback/{id}` at `viewer`, owner-scoped, with an admin
escape inside the handler.** Needs a new exported role check in
`libs/go-common/auth` (`hasMinRole` is private) and makes one route's authority
depend on the caller's tier, which nothing else in the route table does.
Rejected in favour of §2.2's two routes. (Note the shape is *not* the Ask
session one: `ask_sessions`' delete has no admin escape by design, and #606
explicitly wants one.)

**Add a `{discovery_id, user_id}` index for the "mine" read.** Unnecessary: the
read is one aggregation whose `$match` rides the existing `{discovery_id: 1}`
index, and there is no separate "mine" query to serve.

**A `FEEDBACK_MIN_ROLE` env var.** §2.2 — settled on review, not included.

**Cap the agent's feedback summaries.** §6 — aggregation restores the bound the
cap would have re-created.

---

## 11. Deliberately out of scope

- **`POST …/feedback` takes `project_id` from the request body**, unvalidated
  against the run. Pre-existing, not made worse by this change (the key does not
  include it), and fixing it means deciding what to do with rows whose
  `project_id` is already wrong. Not touched.
- **`Upsert` writes `created_at` on every update**, so it is really "last rated
  at". Pre-existing; harmless for the aggregate; renaming a stored field is not
  this issue.
- **Bookmarks and bookmark lists** are also `member`-gated writes on per-user
  data, but they are a filing feature rather than a feedback/UX signal and the
  review scoped this PR to feedback and read marks. Not touched.
- Any surface outside this repository that consumes the feedback endpoints.
  There are none in this repository beyond the five dashboard pages in §3.

---

**This is a PLAN for review — no implementation has been written. Implementation
follows after approval.**

Closes #606

— Co-coded with Jale 🤖
