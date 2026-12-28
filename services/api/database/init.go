package database

import (
	"context"
	"errors"
	"fmt"
	"time"

	apilog "github.com/decisionbox-io/decisionbox/services/api/internal/log"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

// All collections and indexes used by the DecisionBox platform.
// The API creates them on startup (idempotent — safe to run every time).
//
// Collection names must match between API and Agent:
//
//   projects             — project config (API writes, Agent reads)
//   discoveries          — discovery results (Agent writes, API reads)
//   project_context      — learning context (Agent reads/writes)
//   discovery_debug_logs — debug logs (Agent writes, TTL auto-cleanup)
var schema = []struct {
	Name    string
	Indexes []mongo.IndexModel

	// DropIndexKeys names index KEY PATTERNS that an earlier release created
	// and this one must remove before creating its own. InitDatabase only
	// ever CREATES indexes, so without this there is no way to retire one —
	// and a stale UNIQUE index does not just sit there, it keeps rejecting
	// writes the new key is supposed to allow.
	//
	// Matched on the key pattern rather than the name: an index created
	// without SetName carries Mongo's auto-generated name, and matching the
	// key also catches a hand-created equivalent. Dropping an index loses no
	// data — it was a constraint, not a store.
	DropIndexKeys []bson.D

	// DropExpiringIndexKeys names index KEY PATTERNS this release wants as
	// ORDINARY indexes and an earlier one created as TTLs. They are dropped
	// only while the live index still carries expireAfterSeconds, which is
	// what separates them from DropIndexKeys: the key is wanted, so an
	// unconditional drop would retire this release's own index on every
	// restart and rebuild it, leaving the collection briefly unindexed on a
	// path the dashboard polls.
	//
	// A retired TTL cannot simply be left to CreateMany. Mongo refuses to
	// change an existing index's options in place, so creating the ordinary
	// index beside the TTL of the same name fails the whole call — and with
	// it the boot — rather than quietly taking effect.
	DropExpiringIndexKeys []bson.D
}{
	{
		Name: "projects",
		Indexes: []mongo.IndexModel{
			{Keys: bson.D{{Key: "created_at", Value: -1}}},
			{Keys: bson.D{{Key: "domain", Value: 1}}},
			{Keys: bson.D{{Key: "status", Value: 1}}},
			// Supports the indexing worker's ClaimNextPendingIndex
			// (sorted scan of pending_indexing projects). Partial index —
			// we only care about documents with an explicit status value.
			{
				Keys: bson.D{
					{Key: "schema_index_status", Value: 1},
					{Key: "updated_at", Value: 1},
				},
				Options: options.Index().SetPartialFilterExpression(bson.M{
					"schema_index_status": bson.M{"$exists": true},
				}),
			},
		},
	},
	{
		Name: "discoveries",
		Indexes: []mongo.IndexModel{
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "discovery_date", Value: -1}}},
			{Keys: bson.D{{Key: "project_id", Value: 1}}},
			{Keys: bson.D{{Key: "created_at", Value: -1}}},
			// Answers "which discoveries did this run produce" — the
			// retire step of a resumed run, and the filter that keeps a
			// run's own partial result out of its previous-discovery
			// context. Absent on documents written before resume shipped.
			{Keys: bson.D{{Key: "run_id", Value: 1}}},
		},
	},
	{
		// Exploration checkpoints — the agent writes one row per step of an
		// in-flight run so a crashed run can be resumed; the API reads
		// whether a prefix exists and purges the rows on cancel.
		//
		// The retention TTL is NOT created here: its expiry comes from
		// DISCOVERY_CHECKPOINT_RETENTION, and the agent's EnsureIndexes owns
		// it because it also owns the drop-and-recreate dance a changed
		// expiry needs (expireAfterSeconds cannot be mutated in place).
		// Two creators with two values would conflict on every boot.
		Name: "discovery_checkpoints",
		Indexes: []mongo.IndexModel{
			{
				Keys: bson.D{
					{Key: "run_id", Value: 1},
					{Key: "step_number", Value: 1},
				},
				Options: options.Index().SetUnique(true).SetName("uq_run_step"),
			},
		},
	},
	{
		// Analysis-area checkpoints — the agent writes one row per
		// COMPLETED analysis area of an in-flight run so a resumed run
		// restores those areas instead of re-running them; the API only
		// purges the rows when a run is cancelled or discarded.
		//
		// The unique index is what makes re-analysing an area a replace
		// rather than a duplicate.
		//
		// The retention TTL is NOT created here, for the same reason it is
		// not created for discovery_checkpoints above: its expiry comes from
		// DISCOVERY_CHECKPOINT_RETENTION — which governs both collections —
		// and the agent's EnsureIndexes owns the drop-and-recreate dance a
		// changed expiry needs.
		Name: "discovery_analysis_checkpoints",
		Indexes: []mongo.IndexModel{
			{
				Keys: bson.D{
					{Key: "run_id", Value: 1},
					{Key: "area_id", Value: 1},
				},
				Options: options.Index().SetUnique(true).SetName("uq_run_area"),
			},
		},
	},
	{
		// In-flight analysis drafts — the agent writes one row per analysis
		// area that has been analysed but has not finished its per-insight
		// validation, so a resumed run finishes the area rather than
		// re-analysing it. A separate collection from the checkpoints above
		// precisely so no reader can mistake an unfinished area for a
		// finished one; the api only purges the rows.
		//
		// The retention TTL is NOT created here, for the same reason it is
		// not created for the two collections above: its expiry comes from
		// DISCOVERY_CHECKPOINT_RETENTION — which governs all of them — and
		// the agent's EnsureIndexes owns the drop-and-recreate dance a
		// changed expiry needs.
		Name: "discovery_analysis_drafts",
		Indexes: []mongo.IndexModel{
			{
				Keys: bson.D{
					{Key: "run_id", Value: 1},
					{Key: "area_id", Value: 1},
				},
				Options: options.Index().SetUnique(true).SetName("uq_run_area"),
			},
		},
	},
	{
		// The per-run recommendation checkpoint — the agent writes one row
		// per run whose Phase 5 generation finished, so a resumed run
		// validates those recommendations rather than generating them again.
		// Same TTL reasoning as above; the api only purges the rows.
		Name: "discovery_recommendation_checkpoints",
		Indexes: []mongo.IndexModel{
			{
				Keys:    bson.D{{Key: "run_id", Value: 1}},
				Options: options.Index().SetUnique(true).SetName("uq_run"),
			},
		},
	},
	{
		Name: "project_context",
		Indexes: []mongo.IndexModel{
			{
				Keys:    bson.D{{Key: "project_id", Value: 1}},
				Options: options.Index().SetUnique(true),
			},
			{Keys: bson.D{{Key: "updated_at", Value: -1}}},
		},
	},
	{
		Name: "discovery_runs",
		Indexes: []mongo.IndexModel{
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "started_at", Value: -1}}},
			// Same keys, restricted to runs that have not been discarded.
			//
			// The latest-run readers filter on `discarded_at: nil`, and that
			// predicate is enough to lose the DISTINCT_SCAN the plain index
			// gives their $group-$first aggregation: measured on Mongo 7 with
			// three projects of 1,000 runs, examined documents went from 3 to
			// 3,000 — a full-history fetch on every project-list request,
			// which the review rules reject on a hot path. The partial index
			// restores the scan (3 documents, DISTINCT_SCAN, and the
			// discarded runs still correctly excluded).
			//
			// `discarded_at: nil` in a partialFilterExpression covers the
			// missing field as well as an explicit null, which is what makes
			// it match every run that was never discarded.
			{
				Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "started_at", Value: -1}},
				Options: options.Index().
					SetName("project_started_not_discarded").
					SetPartialFilterExpression(bson.M{"discarded_at": nil}),
			},
			// The resumed-run pass of the same readers, which sorts on
			// last_resumed_at instead of started_at: a resumed run keeps its
			// original started_at, so the pass above hides it behind any
			// newer run once it is no longer active.
			//
			// Needs its own index for exactly the reason the one above does.
			// LatestByProjects depends on streaming each $group-$first off an
			// index rather than doing a blocking in-memory sort, and
			// last_resumed_at appeared in no index at all — so that pass
			// fetched every historical run of every project on the list,
			// measured at the same 3,000 examined documents for three
			// projects of 1,000 runs, and with ZERO resumed runs among them.
			//
			// Same partial expression, so the discarded filter does not throw
			// the scan away again.
			{
				Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "last_resumed_at", Value: -1}},
				Options: options.Index().
					SetName("project_resumed_not_discarded").
					SetPartialFilterExpression(bson.M{"discarded_at": nil}),
			},
			{Keys: bson.D{{Key: "status", Value: 1}}},
			// Supports the run-completion dispatcher's FIFO scan
			// (status terminal, completion_hooks_fired_at unset,
			// ordered by started_at ascending). Compound index keeps
			// the per-tick query bounded even when the collection
			// has tens of thousands of historical runs.
			{
				Keys: bson.D{
					{Key: "status", Value: 1},
					{Key: "completion_hooks_fired_at", Value: 1},
					{Key: "started_at", Value: 1},
				},
			},
		},
	},
	{
		Name:    "pricing",
		Indexes: []mongo.IndexModel{},
	},
	{
		// Feedback — one row per (run, target, READER). The unique index is
		// what makes a second reader's rating its own row instead of an
		// overwrite of the first's, and what makes the per-reader upsert
		// race-safe.
		//
		// The earlier index omitted user_id and was unique, so it rejected
		// the second reader outright. Dropping it is not conditional on
		// anything: InitDatabase created it on every startup, so EVERY
		// deployment that has ever run has it, whether or not a single
		// rating was ever cast — and while it is there the new key is
		// unreachable.
		//
		// The plain discovery_id index stays: it serves both the per-run
		// aggregation and the cascade that deletes a project's feedback.
		Name:          "feedback",
		Indexes:       feedbackIndexes(),
		DropIndexKeys: []bson.D{legacyFeedbackTargetKey},
	},
	{
		Name: "insights",
		Indexes: []mongo.IndexModel{
			// `_id` is part of this one because the creation-order list sort
			// ends with it: without a unique final key that order is not
			// total, and under limit/offset paging a tie means a document can
			// come back twice or not at all. A two-key index can no longer
			// serve a three-key sort, so leaving it short would turn every
			// `?sort=created_at` page into a blocking in-memory sort over the
			// project's whole history. Deployments that already created the
			// two-key form keep it, unused.
			{Keys: bson.D{
				{Key: "project_id", Value: 1},
				{Key: "created_at", Value: -1},
				{Key: "_id", Value: 1},
			}},
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "analysis_area", Value: 1}}},
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "severity", Value: 1}}},
			{Keys: bson.D{{Key: "discovery_id", Value: 1}}},
			{Keys: bson.D{{Key: "embedding_model", Value: 1}}},
			// The default list order. All three keys, in these directions,
			// because that is the sort the read path issues -- an index on the
			// score alone would leave Mongo sorting a project's whole history
			// in memory to break the ties, and a run's documents routinely tie
			// on both the score and `created_at` (the agent stamps one
			// timestamp per batch). See database.ListSort.
			{Keys: bson.D{
				{Key: "project_id", Value: 1},
				{Key: "scoring.priority_score", Value: -1},
				{Key: "created_at", Value: -1},
				{Key: "_id", Value: 1},
			}},
		},
	},
	{
		Name: "recommendations",
		Indexes: []mongo.IndexModel{
			// The same, for the same reason. See the insights entry above.
			{Keys: bson.D{
				{Key: "project_id", Value: 1},
				{Key: "created_at", Value: -1},
				{Key: "_id", Value: 1},
			}},
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "recommendation_category", Value: 1}}},
			{Keys: bson.D{{Key: "discovery_id", Value: 1}}},
			{Keys: bson.D{{Key: "embedding_model", Value: 1}}},
			// The same, for the recommendations list.
			{Keys: bson.D{
				{Key: "project_id", Value: 1},
				{Key: "scoring.priority_score", Value: -1},
				{Key: "created_at", Value: -1},
				{Key: "_id", Value: 1},
			}},
		},
	},
	{
		Name: "search_history",
		Indexes: []mongo.IndexModel{
			{Keys: bson.D{{Key: "user_id", Value: 1}, {Key: "created_at", Value: -1}}},
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "created_at", Value: -1}}},
			{
				Keys:    bson.D{{Key: "created_at", Value: 1}},
				Options: options.Index().SetExpireAfterSeconds(90 * 24 * 60 * 60), // 90 day TTL
			},
		},
	},
	{
		Name: "ask_sessions",
		Indexes: []mongo.IndexModel{
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "updated_at", Value: -1}}},
			// The conversation list: a project's sessions belonging to one user,
			// newest first. Replaces a {user_id, updated_at} index that nothing
			// ever queried. Creating indexes is all this does — the old one is
			// left in place on an existing deployment, unused as it always was,
			// for an operator to drop.
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "user_id", Value: 1}, {Key: "updated_at", Value: -1}}},
		},
	},
	{
		Name: "domain_packs",
		Indexes: []mongo.IndexModel{
			{
				Keys:    bson.D{{Key: "slug", Value: 1}},
				Options: options.Index().SetUnique(true),
			},
			{Keys: bson.D{{Key: "is_published", Value: 1}}},
			{Keys: bson.D{{Key: "created_at", Value: -1}}},
		},
	},
	{
		Name: "bookmark_lists",
		Indexes: []mongo.IndexModel{
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "user_id", Value: 1}, {Key: "updated_at", Value: -1}}},
		},
	},
	{
		Name: "bookmarks",
		Indexes: []mongo.IndexModel{
			{Keys: bson.D{{Key: "list_id", Value: 1}, {Key: "created_at", Value: -1}}},
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "user_id", Value: 1}, {Key: "target_type", Value: 1}, {Key: "target_id", Value: 1}}},
			{
				Keys:    bson.D{{Key: "list_id", Value: 1}, {Key: "target_type", Value: 1}, {Key: "target_id", Value: 1}},
				Options: options.Index().SetUnique(true),
			},
		},
	},
	{
		Name: "read_marks",
		Indexes: []mongo.IndexModel{
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "user_id", Value: 1}, {Key: "target_type", Value: 1}}},
			{
				Keys:    bson.D{{Key: "project_id", Value: 1}, {Key: "user_id", Value: 1}, {Key: "target_type", Value: 1}, {Key: "target_id", Value: 1}},
				Options: options.Index().SetUnique(true),
			},
		},
	},
	{
		Name: "discovery_debug_logs",
		Indexes: []mongo.IndexModel{
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "timestamp", Value: -1}}},
			// Compound (run_id, created_at) — supports the dashboard's live-tail
			// endpoint which filters by run_id and `created_at > since` and sorts
			// ascending. Without the `created_at` key Mongo does an in-memory
			// sort on every 2s poll.
			{Keys: bson.D{{Key: "discovery_run_id", Value: 1}, {Key: "created_at", Value: 1}}},
			{
				Keys:    bson.D{{Key: "timestamp", Value: 1}},
				Options: options.Index().SetExpireAfterSeconds(30 * 24 * 60 * 60), // 30 day TTL
			},
		},
	},
	{
		Name: "project_schema_index_progress",
		Indexes: []mongo.IndexModel{
			{
				// One-progress-doc-per-project. The worker upserts by
				// project_id; the dashboard polls by project_id.
				Keys:    bson.D{{Key: "project_id", Value: 1}},
				Options: options.Index().SetUnique(true),
			},
		},
	},
	{
		Name: "project_schema_index_runs",
		Indexes: []mongo.IndexModel{
			// Project roll-up: newest runs across all datasources (the
			// project-page per-datasource status lines).
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "finished_at", Value: -1}}},
			// Per-datasource history list (the primary query — the Data
			// Warehouse panel's index-run history table).
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "datasource_id", Value: 1}, {Key: "finished_at", Value: -1}}},
			// One result doc per (project, datasource, run): the agent upserts
			// by this key so a retried stamp can't duplicate the row. No TTL —
			// this is the durable audit record (progress + logs keep theirs).
			{
				Keys:    bson.D{{Key: "project_id", Value: 1}, {Key: "datasource_id", Value: 1}, {Key: "run_id", Value: 1}},
				Options: options.Index().SetUnique(true),
			},
		},
	},
	{
		Name: "project_schema_edits",
		Indexes: []mongo.IndexModel{
			// Audit-trail list + CountSince: newest edits for a project.
			// Also covers the "edits since last index" count (project_id + at).
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "at", Value: -1}}},
			// Per-datasource trail (the editor filters to one data source).
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "datasource_id", Value: 1}, {Key: "at", Value: -1}}},
			// No TTL and no unique key — append-only durable audit: manual edits
			// are wiped by the next re-index, but this trail is what lets a user
			// review + re-apply what they changed, so it must outlive the edit.
		},
	},
	{
		// The cached warehouse schema a discovery run and an Ask turn both
		// read. Its retention TTL is NOT created here: the expiry comes from
		// SCHEMA_CACHE_IDLE_RETENTION and it hangs off last_used_at, so
		// SchemaCacheRepository.EnsureIndexes owns it — it also owns the
		// drop-and-recreate a changed value needs, which CreateMany cannot do.
		// One creator only, or the two would fight over the same index name.
		Name: "project_schema_cache",
		// cached_at carried a 7-day TTL until the idle retention replaced it.
		// It has to go before the plain index below can be created, and it is
		// matched on expireAfterSeconds rather than on the key alone because
		// this release still wants that key — as an ordinary index.
		DropExpiringIndexKeys: []bson.D{{{Key: "cached_at", Value: 1}}},
		Indexes: []mongo.IndexModel{
			// Cache lookup path: Find({project_id, warehouse_hash}).
			// Compound index keeps hits cheap even with thousands of
			// (project × warehouse-config) rows.
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "warehouse_hash", Value: 1}}},
			// Save() deletes all prior rows for a project_id before
			// inserting fresh ones — the standalone project_id index
			// keeps that delete cheap.
			{Keys: bson.D{{Key: "project_id", Value: 1}}},
			// cached_at, indexed but no longer expiring. Both readers of it
			// sort on it descending — /cache-info's LastCachedAt and the
			// schema editor's DatasourceCachedAt cutoff — so retiring the TTL
			// without leaving the key indexed would turn each of them into a
			// collection scan over every cached table in the deployment.
			{Keys: bson.D{{Key: "cached_at", Value: 1}}},
		},
	},
	{
		// The structure a datasource's index was built from. Read once at the
		// start of an index run and replaced at the end of a successful one,
		// so the access pattern is a single point lookup.
		//
		// No TTL, deliberately. The cache this describes has one, and that
		// asymmetry is the point: a fingerprint reaped alongside the cache
		// would leave the next index unable to tell a reaped cache from a
		// changed warehouse. It is purged with the project instead.
		Name: "project_schema_fingerprints",
		Indexes: []mongo.IndexModel{
			// One current document per datasource per configuration, which is
			// also the only read. Unique so two concurrent index runs of the
			// same datasource cannot leave two structures behind for the next
			// run to choose between.
			{
				Keys: bson.D{
					{Key: "project_id", Value: 1},
					{Key: "warehouse_id", Value: 1},
					{Key: "warehouse_hash", Value: 1},
				},
				Options: options.Index().SetUnique(true),
			},
			// Project delete fans out one DeleteMany per collection.
			{Keys: bson.D{{Key: "project_id", Value: 1}}},
		},
	},
	{
		// Detected structural changes, append-only.
		Name: "project_schema_changes",
		Indexes: []mongo.IndexModel{
			// Newest changes for a project, optionally for one datasource —
			// the order a review reads them in.
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "detected_at", Value: -1}}},
			{Keys: bson.D{
				{Key: "project_id", Value: 1},
				{Key: "warehouse_id", Value: 1},
				{Key: "detected_at", Value: -1},
			}},
			// No TTL and no unique key: this is the durable record of what
			// changed, like project_schema_edits. Two changes to the same
			// datasource are two records, so nothing here is keyed to collapse
			// them.
		},
	},
	{
		Name: "project_schema_index_logs",
		Indexes: []mongo.IndexModel{
			// Dashboard poll path: by project_id ordered by created_at.
			// Paired index keeps the since-cursor query cheap even
			// when the collection has millions of rows from historical
			// runs.
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "created_at", Value: 1}}},
			// 7-day TTL. Indexing runs produce ~one line per table
			// (FINPORT ~1500 lines) — keeping a week of history is
			// plenty for debugging and cheap on storage.
			{
				Keys:    bson.D{{Key: "created_at", Value: 1}},
				Options: options.Index().SetExpireAfterSeconds(7 * 24 * 60 * 60),
			},
		},
	},
	{
		Name: "validation_jobs",
		Indexes: []mongo.IndexModel{
			// Worker poll path: scan pending jobs scoped to this
			// project. Sort key (enqueued_at) is added at the query
			// site for FIFO claim order.
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "status", Value: 1}}},
			// "Is there a job for this doc?" lookup. doc_kind in the
			// key prevents a future insight/rec UUID collision from
			// cross-matching.
			{Keys: bson.D{{Key: "discovery_id", Value: 1}, {Key: "doc_kind", Value: 1}, {Key: "doc_id", Value: 1}}},
			// Active-job uniqueness invariant: at most one
			// non-terminal job per (discovery, doc_kind, doc_id).
			// Handler-side 409 is racy under concurrent clicks; this
			// partial unique index makes Mongo enforce the invariant.
			// Inserts on conflict throw E11000, which the handler
			// converts to 409.
			{
				Keys: bson.D{{Key: "discovery_id", Value: 1}, {Key: "doc_kind", Value: 1}, {Key: "doc_id", Value: 1}},
				Options: options.Index().
					SetUnique(true).
					SetName("uniq_active_validation_job").
					SetPartialFilterExpression(bson.M{
						"status": bson.M{"$in": []string{
							"pending", "running",
						}},
					}),
			},
			// 7-day TTL on terminal rows. The partial filter scopes the
			// expiry to (completed | failed | cancelled) — a plain
			// completed_at TTL would also expire pending/running jobs
			// that simply haven't reached completed_at yet (it's
			// undefined on those rows). The partial filter is the
			// durable safety net.
			{
				Keys: bson.D{{Key: "completed_at", Value: 1}},
				Options: options.Index().
					SetName("ttl_validation_job_terminal").
					SetExpireAfterSeconds(7 * 24 * 60 * 60).
					SetPartialFilterExpression(bson.M{
						"status": bson.M{"$in": []string{
							"completed", "failed", "cancelled",
						}},
					}),
			},
		},
	},
	{
		// Batch SQL compile-check jobs (--mode=validate-sql). Unlike
		// validation_jobs there is no (discovery, doc) active-job
		// uniqueness invariant — a batch is keyed only by its own id.
		Name: "sql_validation_jobs",
		Indexes: []mongo.IndexModel{
			// Per-project lookup / scan of pending jobs. Mirrors the
			// validation_jobs worker-poll index even though SQL
			// validation has no in-API worker today — keeps the claim
			// scan (status=pending scoped to a project) cheap.
			{Keys: bson.D{{Key: "project_id", Value: 1}, {Key: "status", Value: 1}}},
			// 7-day TTL on terminal rows, scoped to terminal statuses
			// only so still-queued / in-flight rows (whose
			// completed_at is undefined) are never expired early.
			{
				Keys: bson.D{{Key: "completed_at", Value: 1}},
				Options: options.Index().
					SetName("ttl_sql_validation_job_terminal").
					SetExpireAfterSeconds(7 * 24 * 60 * 60).
					SetPartialFilterExpression(bson.M{
						"status": bson.M{"$in": []string{
							"completed", "failed", "cancelled",
						}},
					}),
			},
		},
	},
}

// feedbackIndexes is the feedback collection's index set, named so the
// migration test can assert against the real thing rather than a copy of it
// that can drift.
func feedbackIndexes() []mongo.IndexModel {
	return []mongo.IndexModel{
		// Serves both the per-run aggregation and the cascade that removes a
		// project's feedback.
		{Keys: bson.D{{Key: "discovery_id", Value: 1}}},
		// One row per (run, target, READER). This is what makes a second
		// reader's rating its own row instead of an overwrite of the first's,
		// and what makes the per-reader upsert race-safe.
		{
			Keys: bson.D{
				{Key: "discovery_id", Value: 1},
				{Key: "target_type", Value: 1},
				{Key: "target_id", Value: 1},
				{Key: "user_id", Value: 1},
			},
			Options: options.Index().SetUnique(true).SetName("uq_feedback_target_user"),
		},
	}
}

// legacyFeedbackTargetKey is the key of the unique index that enforced ONE
// rating per finding for the whole project. It omits the author, so left in
// place it rejects the second reader with a duplicate-key error even once the
// four-field index exists — the new key would be unreachable on every
// deployment that already has data. Dropped by InitDatabase.
var legacyFeedbackTargetKey = bson.D{
	{Key: "discovery_id", Value: 1},
	{Key: "target_type", Value: 1},
	{Key: "target_id", Value: 1},
}

// InitDatabase creates all collections and indexes on startup, and runs the
// data migrations that have to land before the indexes they belong with.
// Idempotent — safe to call on every startup.
func InitDatabase(ctx context.Context, db *DB) error {
	initCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	for _, col := range schema {
		if err := dropLegacyIndexes(initCtx, db.Collection(col.Name), col.DropIndexKeys, col.DropExpiringIndexKeys); err != nil {
			return fmt.Errorf("init %s indexes: %w", col.Name, err)
		}
		if len(col.Indexes) > 0 {
			if _, err := db.Collection(col.Name).Indexes().CreateMany(initCtx, col.Indexes); err != nil {
				return fmt.Errorf("init %s indexes: %w", col.Name, err)
			}
		}
		apilog.WithFields(apilog.Fields{
			"collection": col.Name,
			"indexes":    len(col.Indexes),
		}).Debug("Collection initialized")
	}

	// The schema cache's idle retention — the one index the declarative table
	// above cannot express, because its expiry is configuration rather than a
	// constant. It runs after the loop so the legacy TTL on cached_at is
	// already gone, and before anything serves a request, so a boot either has
	// the reaper this release intends or does not come up at all.
	schemaCache := NewSchemaCacheRepository(db)
	if err := schemaCache.EnsureIndexes(initCtx); err != nil {
		return fmt.Errorf("init project_schema_cache idle retention: %w", err)
	}
	// Then date the rows an earlier release wrote without the field the
	// retention expires on. On ctx rather than initCtx: it is a one-time
	// write over every cached row of the deployment, and holding it to the
	// deadline the index creations share would turn a slow migration into an
	// API that never comes up. Every later boot is one index lookup.
	if err := schemaCache.BackfillLastUsedAt(ctx); err != nil {
		return fmt.Errorf("init project_schema_cache retention stamps: %w", err)
	}

	return nil
}

// dropLegacyIndexes removes the indexes on col that this release retires:
// every index whose key pattern is one of keys, and every TTL whose key
// pattern is one of expiringKeys. Name-independent on purpose — see
// schema.DropIndexKeys.
//
// A missing index and a collection that does not exist yet are both the normal
// state of a fresh deployment and are not errors. Anything else is returned:
// silently leaving a stale unique index in place is how a new key becomes
// unreachable.
func dropLegacyIndexes(ctx context.Context, col *mongo.Collection, keys, expiringKeys []bson.D) error {
	if len(keys) == 0 && len(expiringKeys) == 0 {
		return nil
	}
	specs, err := col.Indexes().ListSpecifications(ctx)
	if err != nil {
		if isNamespaceNotFound(err) {
			return nil
		}
		return fmt.Errorf("list indexes on %s: %w", col.Name(), err)
	}
	for _, name := range legacyIndexDrops(specs, keys, expiringKeys) {
		if _, err := col.Indexes().DropOne(ctx, name); err != nil {
			if isIndexNotFound(err) {
				continue
			}
			return fmt.Errorf("drop legacy index %s on %s: %w", name, col.Name(), err)
		}
		apilog.WithFields(apilog.Fields{
			"collection": col.Name(),
			"index":      name,
		}).Info("Dropped legacy index superseded by this release")
	}
	return nil
}

// legacyIndexDrops names the indexes in specs that have to go: those whose key
// pattern is in keys, and those whose key pattern is in expiringKeys AND that
// still carry expireAfterSeconds.
//
// Kept apart from the Mongo calls because both of its answers are
// consequential and neither is observable at a glance. Answering "drop" on an
// index this release wants takes the collection out from under a live query
// path on every restart; answering "keep" on a retired TTL fails the boot,
// because the ordinary index of the same name cannot then be created. A pure
// function is a function both branches can be tested on, without a database.
func legacyIndexDrops(specs []*mongo.IndexSpecification, keys, expiringKeys []bson.D) []string {
	var out []string
	for _, spec := range specs {
		if spec == nil {
			continue
		}
		if matchesAnyIndexKey(spec.KeysDocument, keys) {
			out = append(out, spec.Name)
			continue
		}
		// An index whose key this release still wants, and which an earlier
		// one created as a TTL. Once it has been dropped and recreated plain,
		// expireAfterSeconds is absent and it is left alone from then on.
		if spec.ExpireAfterSeconds != nil && matchesAnyIndexKey(spec.KeysDocument, expiringKeys) {
			out = append(out, spec.Name)
		}
	}
	return out
}

// matchesAnyIndexKey reports whether an index's stored key document is one of
// the wanted key patterns.
func matchesAnyIndexKey(stored bson.Raw, keys []bson.D) bool {
	for _, key := range keys {
		if indexKeyEquals(stored, key) {
			return true
		}
	}
	return false
}

// indexKeyEquals compares an index's stored key document with a wanted key
// pattern: same fields, same order, same directions.
func indexKeyEquals(stored bson.Raw, want bson.D) bool {
	elems, err := stored.Elements()
	if err != nil || len(elems) != len(want) {
		return false
	}
	for i, elem := range elems {
		if elem.Key() != want[i].Key {
			return false
		}
		got, ok := elem.Value().AsInt64OK()
		if !ok {
			return false
		}
		wantDir, ok := indexDirection(want[i].Value)
		if !ok || got != wantDir {
			return false
		}
	}
	return true
}

// indexDirection normalises an index key's direction to int64.
//
// bson.D holds `any`, so a key written `{Key: "x", Value: 1}` is an int while
// the same direction written by another hand can be an int32, int64 or float64.
// A type switch rather than a single assertion because the cost of getting
// this wrong is the worst failure this change has: a direction that does not
// compare equal means a legacy UNIQUE index is silently left in place, and the
// new key becomes unreachable.
func indexDirection(v any) (int64, bool) {
	switch d := v.(type) {
	case int:
		return int64(d), true
	case int32:
		return int64(d), true
	case int64:
		return d, true
	case float64:
		return int64(d), true
	default:
		return 0, false
	}
}

// Mongo error codes this package has to tell apart.
//
// IndexNotFound and NamespaceNotFound both mean "there was nothing to drop",
// which on a fresh deployment is the expected answer rather than a failure.
const (
	mongoErrIndexNotFound     = 27
	mongoErrNamespaceNotFound = 26

	// mongoErrIndexOptionsConflict is Mongo's refusal to change an existing
	// index's options in place: creating an index under a name that already
	// exists with a different expireAfterSeconds returns this instead of
	// updating it. The only recovery is to drop that index and create it
	// again, which is what a changed retention setting needs.
	mongoErrIndexOptionsConflict = 85
)

func isIndexNotFound(err error) bool { return hasMongoCode(err, mongoErrIndexNotFound) }

func isNamespaceNotFound(err error) bool { return hasMongoCode(err, mongoErrNamespaceNotFound) }

func isIndexOptionsConflict(err error) bool {
	return hasMongoCode(err, mongoErrIndexOptionsConflict)
}

// hasMongoCode reports whether err carries the given server error code, in
// either shape the driver returns one: a command error, and the per-write
// errors of a bulk write. Both are checked because an index creation reports
// the same refusal either way depending on how the driver batched it, and a
// miss here reads as an unrecognised failure.
func hasMongoCode(err error, code int32) bool {
	var ce mongo.CommandError
	if errors.As(err, &ce) {
		return ce.Code == code
	}
	var we mongo.WriteException
	if errors.As(err, &we) {
		for _, e := range we.WriteErrors {
			// Widened rather than narrowed: a write error's code is an int,
			// and converting it down to int32 is the conversion that can
			// overflow.
			if e.Code == int(code) {
				return true
			}
		}
	}
	return false
}
