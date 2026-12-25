package database

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"time"

	goauth "github.com/decisionbox-io/decisionbox/libs/go-common/auth"
	gomongo "github.com/decisionbox-io/decisionbox/libs/go-common/mongodb"
	"github.com/decisionbox-io/decisionbox/services/api/models"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/bson/primitive"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

// DB wraps the MongoDB client for the API service.
type DB struct {
	client *gomongo.Client
}

func New(client *gomongo.Client) *DB {
	return &DB{client: client}
}

func (db *DB) Collection(name string) *mongo.Collection {
	return db.client.Collection(name)
}

// --- Project Repository ---

type ProjectRepository struct {
	col *mongo.Collection
	db  *DB // kept for cross-collection cascade deletes; nil-safe paths exist
}

func NewProjectRepository(db *DB) *ProjectRepository {
	return &ProjectRepository{col: db.Collection("projects"), db: db}
}

func (r *ProjectRepository) GetCollection() *mongo.Collection {
	return r.col
}

// Create inserts a new project. The `_id` is always a Mongo-generated
// ObjectID — any value the caller put in p.ID is discarded so production
// and tests share a single id shape (see also Update / Delete /
// SetSchemaIndexStatus, which all assume ObjectID).
func (r *ProjectRepository) Create(ctx context.Context, p *models.Project) error {
	p.ID = "" // force Mongo to generate an ObjectID
	p.CreatedAt = time.Now()
	p.UpdatedAt = time.Now()
	if p.Status == "" {
		p.Status = "active"
	}

	result, err := r.col.InsertOne(ctx, p)
	if err != nil {
		return fmt.Errorf("insert project: %w", err)
	}

	oid, ok := result.InsertedID.(primitive.ObjectID)
	if !ok {
		return fmt.Errorf("insert project: expected ObjectID, got %T", result.InsertedID)
	}
	p.ID = oid.Hex()
	return nil
}

func (r *ProjectRepository) GetByID(ctx context.Context, id string) (*models.Project, error) {
	oid, err := primitive.ObjectIDFromHex(id)
	if err != nil {
		return nil, fmt.Errorf("invalid project id %q: %w", id, err)
	}

	var p models.Project
	if err := r.col.FindOne(ctx, bson.M{"_id": oid}).Decode(&p); err != nil {
		if err == mongo.ErrNoDocuments {
			return nil, nil
		}
		return nil, fmt.Errorf("find project: %w", err)
	}
	return &p, nil
}

func (r *ProjectRepository) List(ctx context.Context, limit, offset int) ([]*models.Project, error) {
	if limit <= 0 {
		limit = 50
	}

	opts := options.Find().
		SetSort(bson.D{{Key: "created_at", Value: -1}}).
		SetLimit(int64(limit)).
		SetSkip(int64(offset))

	cursor, err := r.col.Find(ctx, projectAccessFilter(ctx), opts)
	if err != nil {
		return nil, fmt.Errorf("list projects: %w", err)
	}
	defer cursor.Close(ctx)

	var projects []*models.Project
	if err := cursor.All(ctx, &projects); err != nil {
		return nil, fmt.Errorf("decode projects: %w", err)
	}
	return projects, nil
}

// projectAccessFilter builds the Mongo predicate that scopes a project list to
// what the request principal may access, from the principal stored in ctx by
// the auth middleware. It mirrors auth.CanAccessProject so the list query and
// the per-document guard (used by Get + the mutating handlers) agree.
//
// No principal in ctx (internal / non-HTTP callers) ⇒ empty filter (all
// projects). Admin / owner ⇒ no role restriction (deployment/org-wide). Every
// other principal sees only OPEN projects (allowed_roles empty/absent) plus
// those whose allowed_roles intersect its roles. Org scoping is applied only
// when the principal carries a non-empty org id; a project with no org id stays
// visible (legacy / single-org self-hosted).
func projectAccessFilter(ctx context.Context) bson.M {
	p, ok := goauth.FromContext(ctx)
	if !ok || p == nil {
		return bson.M{}
	}

	var and []bson.M

	if p.OrgID != "" {
		and = append(and, bson.M{"$or": []bson.M{
			{"org_id": bson.M{"$exists": false}},
			{"org_id": ""},
			{"org_id": p.OrgID},
		}})
	}

	isAdmin := false
	for _, role := range p.Roles {
		if role == goauth.RoleAdmin || role == goauth.RoleOwner {
			isAdmin = true
			break
		}
	}
	if !isAdmin {
		roles := p.Roles
		if roles == nil {
			roles = []string{}
		}
		and = append(and, bson.M{"$or": []bson.M{
			{"allowed_roles": bson.M{"$exists": false}},
			{"allowed_roles": bson.M{"$size": 0}},
			{"allowed_roles": bson.M{"$in": roles}},
		}})
	}

	if len(and) == 0 {
		return bson.M{}
	}
	return bson.M{"$and": and}
}

// clearableProjectFields are the omitempty fields a handler may legitimately
// CLEAR by resolving them to empty, paired with the test for "the handler
// resolved this to empty".
//
// $set alone cannot express a clear: every one of these is tagged omitempty,
// so a nil or empty value omits the key and leaves the stored value in place.
// That made the documented blurb_llm clear path — existing.BlurbLLM = nil on
// an empty-provider request, which the enterprise generate page relies on —
// a silent no-op, and per-layer models need removal to actually remove.
//
// The list is explicit rather than derived from the struct on purpose. Update
// is always handed the MERGED `existing` project, so a field the client did
// not send is still populated and must survive; only a field a handler
// deliberately resolved to empty may be unset. Inferring that from omitempty
// alone would turn every unsent pointer toggle into a reset.
var clearableProjectFields = []struct {
	bsonName string
	cleared  func(*models.Project) bool
}{
	{"blurb_llm", func(p *models.Project) bool { return p.BlurbLLM == nil }},
	{"llm_providers", func(p *models.Project) bool { return len(p.LLMProviders) == 0 }},
	{"layer_models", func(p *models.Project) bool { return len(p.LayerModels) == 0 }},
	// The version stamp has to go with the rows it describes. It is
	// omitempty too, so a configuration cleared back to nothing would leave
	// the stored version behind — and a project with no rows but a version
	// reads back as CONFIGURED, skipping the review it was just reset for.
	{"llm_config_version", func(p *models.Project) bool { return p.LLMConfigVersion == 0 }},
	// The project-wide risk category weights, for the same reason as the
	// rows above: the field is omitempty, so a cleared map is absent from the
	// $set and the stored weights survive. The next read restores them and
	// every discovery after it keeps using weights the operator removed.
	{"category_weights", func(p *models.Project) bool { return len(p.CategoryWeights) == 0 }},
}

// clearedProjectFields returns the $unset document for the clearable fields
// this project resolved to empty.
func clearedProjectFields(p *models.Project) bson.M {
	unset := bson.M{}
	for _, f := range clearableProjectFields {
		if f.cleared(p) {
			unset[f.bsonName] = ""
		}
	}
	return unset
}

// ErrLLMConfigRevisionConflict is returned when a conditional LLM
// configuration write does not match the project's stored revision.
var ErrLLMConfigRevisionConflict = errors.New("the LLM configuration changed since it was read")

func (r *ProjectRepository) Update(ctx context.Context, id string, p *models.Project) error {
	return r.update(ctx, id, p, nil, ProjectWriteOptions{})
}

// UpdateProjectWrite writes with the LLM-configuration options below.
func (r *ProjectRepository) UpdateProjectWrite(ctx context.Context, id string, p *models.Project, opts ProjectWriteOptions) error {
	if opts.ExpectLLMConfigRevision == nil {
		return r.update(ctx, id, p, nil, opts)
	}
	return r.update(ctx, id, p, revisionFilter(*opts.ExpectLLMConfigRevision), opts)
}

// revisionFilter matches a stored revision, accepting both spellings of zero:
// the field is omitempty in bson, and every project written before it existed
// has none.
func revisionFilter(expected int) bson.M {
	if expected == 0 {
		return bson.M{"$in": bson.A{0, nil}}
	}
	return bson.M{"$eq": expected}
}

func (r *ProjectRepository) update(
	ctx context.Context,
	id string,
	p *models.Project,
	revisionPin bson.M,
	opts ProjectWriteOptions,
) error {
	oid, err := primitive.ObjectIDFromHex(id)
	if err != nil {
		return fmt.Errorf("invalid project id %q: %w", id, err)
	}

	// Zero p.ID so Mongo's $set doesn't try to update the immutable
	// _id field, but restore it on the way out — handlers reuse the
	// passed-in struct as their JSON response, and a wiped id leaks
	// to the dashboard as "" causing the next PUT to /api/v1/projects/
	// → 405 (regression bite on 2026-04-28 in a wizard blurb step).
	p.ID = ""
	p.UpdatedAt = time.Now()

	// The revision is never SET from a value this process computed.
	//
	// Two requests that read revision 1 and compute different configurations
	// would both propose 2, and whichever landed second would publish its
	// configuration under a revision an editor already holds — so a stale
	// save would pass the precondition. $inc makes the advance part of the
	// atomic write instead: two changing writes get 2 and 3, and the editor
	// holding 2 is stale, which is the truth.
	revision := p.LLMConfigRevision
	p.LLMConfigRevision = 0 // omitempty keeps it out of $set

	set, err := projectSetDocument(p)
	if err != nil {
		return err
	}
	unset := clearedProjectFields(p)

	// Only the fields this request actually CHANGED.
	//
	// The update handler reads the project, merges a request onto it and
	// writes the whole struct back, so by default every write carries a copy
	// of every field — including the ones it never touched, as they were when
	// it read them. A write that lands after someone else's therefore reverts
	// them. That is a single hazard with as many entrances as there are
	// fields and callers, and it was found over and over, one entrance at a
	// time: an unpinned configuration write, a rename, a prompts write, the
	// lazy prompt seeder.
	//
	// Diffing against what the caller read closes all of them together, and
	// asks nothing of the caller but the truth about what it read. A field
	// the request did not touch is byte-identical and simply is not written;
	// one the handler derived — a mirror, a stamp, a normalisation — differs
	// and is.
	if opts.Baseline != nil {
		base, berr := projectSetDocument(opts.Baseline)
		if berr != nil {
			return berr
		}
		for k, v := range set {
			// updated_at always moves and is always this write's to set.
			if k == "updated_at" {
				continue
			}
			if before, had := base[k]; had && sameBSONValue(before, v) {
				delete(set, k)
			}
		}
		// The REMOVALS are scoped the same way, and for the same reason.
		//
		// clearedProjectFields asks "is this field empty in what I am about
		// to write", which on a stale read is also true of a field that was
		// empty when this request READ the project and has been filled since.
		// Unsetting that deletes someone else's new value — and worse than
		// the $set case, because a deletion leaves nothing behind: a rename
		// made from a read of an unconfigured project would erase the
		// configuration its first save had just stored. A removal is only
		// this request's to make if it had something to remove.
		for k := range unset {
			if _, had := base[k]; !had {
				delete(unset, k)
			}
		}
	}

	update := bson.M{"$set": set}
	if opts.AdvanceLLMConfigRevision {
		update["$inc"] = bson.M{"llm_config_revision": 1}
	}
	if len(unset) > 0 {
		update["$unset"] = unset
	}

	filter := bson.M{"_id": oid}
	if revisionPin != nil {
		filter["llm_config_revision"] = revisionPin
	}

	// FindOneAndUpdate, returning the document AFTER the write, whenever this
	// write was scoped to what it changed or advances the revision.
	//
	// Both for the same reason: the caller's struct is the merge target AND
	// its JSON response, so what it holds is what this request computed — not
	// what is stored. For a scoped write those differ by exactly the fields
	// it deliberately did not write, and the handler reads some of them back
	// out (llm_config_required comes from the configuration), so a rename
	// could answer that a project still needs setup moments after it was
	// configured. For the revision they differ because the increment belongs
	// to Mongo. Reading the post-image settles both without either layer
	// guessing.
	if opts.Baseline != nil || opts.AdvanceLLMConfigRevision {
		var after models.Project
		ferr := r.col.FindOneAndUpdate(ctx, filter, update,
			options.FindOneAndUpdate().SetReturnDocument(options.After),
		).Decode(&after)
		if ferr != nil {
			if errors.Is(ferr, mongo.ErrNoDocuments) {
				p.ID = id
				return r.revisionMissOrConflict(ctx, oid, revisionPin)
			}
			p.ID = id
			return fmt.Errorf("update project: %w", ferr)
		}
		*p = after
		p.ID = id
		return nil
	}

	result, err := r.col.UpdateOne(ctx, filter, update)
	p.ID = id
	p.LLMConfigRevision = revision
	if err != nil {
		return fmt.Errorf("update project: %w", err)
	}
	if result.MatchedCount == 0 {
		return r.revisionMissOrConflict(ctx, oid, revisionPin)
	}
	return nil
}

// revisionMissOrConflict tells a project that is gone from one whose
// revision moved under us, so a concurrent edit does not report as a missing
// project — the same distinction the Playbook repository draws.
func (r *ProjectRepository) revisionMissOrConflict(ctx context.Context, oid primitive.ObjectID, revisionPin bson.M) error {
	if revisionPin != nil {
		n, cerr := r.col.CountDocuments(ctx, bson.M{"_id": oid})
		if cerr != nil {
			// A timeout or a dropped connection is not a deleted project,
			// and reporting one as the other sends the caller — and whoever
			// reads the log — after the wrong thing.
			return fmt.Errorf("update project: could not tell a revision conflict from a missing project: %w", cerr)
		}
		if n > 0 {
			return ErrLLMConfigRevisionConflict
		}
	}
	return fmt.Errorf("project not found")
}

// projectSetDocument renders the project as the document $set would receive,
// so individual keys can be left out of a write.
func projectSetDocument(p *models.Project) (bson.M, error) {
	raw, err := bson.Marshal(p)
	if err != nil {
		return nil, fmt.Errorf("encode project: %w", err)
	}
	var out bson.M
	if err := bson.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("decode project: %w", err)
	}
	return out, nil
}

// CaptureProjectBaseline deep-copies a project, for ProjectWriteOptions.Baseline.
//
// It has to be DEEP. The merge that follows mutates maps and slices in place
// — normalizeLLMLayerConfig rewrites entry ids through the slice it was
// handed, setDefaultRowToggle writes into the layer-models map — so a
// shallow copy moves with them, the diff sees no change, and the field the
// user actually edited is the one that does not get written. A plain `*p`
// looks right and silently drops edits, which is worse than no baseline at
// all; this exists so no caller has to get that right twice.
//
// Through the same encoder the diff uses, so a round-tripped copy compares
// equal to its original field for field.
func CaptureProjectBaseline(p *models.Project) (*models.Project, error) {
	raw, err := bson.Marshal(p)
	if err != nil {
		return nil, fmt.Errorf("capture project baseline: %w", err)
	}
	var out models.Project
	if err := bson.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("capture project baseline: %w", err)
	}
	out.ID = p.ID
	return &out, nil
}

// sameBSONValue compares two decoded BSON values structurally, so a field
// re-encoded from an unchanged struct compares equal to what is stored.
//
// reflect.DeepEqual is not enough on its own here only because the two sides
// are both freshly decoded from bson.Marshal of the same Go types, which
// makes their shapes directly comparable — so it is exactly enough, and
// saying so is cheaper than a bespoke walk that could disagree with the
// encoder.
func sameBSONValue(a, b interface{}) bool {
	return reflect.DeepEqual(a, b)
}

func (r *ProjectRepository) Delete(ctx context.Context, id string) error {
	oid, err := primitive.ObjectIDFromHex(id)
	if err != nil {
		return fmt.Errorf("invalid project id %q: %w", id, err)
	}

	result, err := r.col.DeleteOne(ctx, bson.M{"_id": oid})
	if err != nil {
		return fmt.Errorf("delete project: %w", err)
	}
	if result.DeletedCount == 0 {
		return fmt.Errorf("project not found")
	}
	return nil
}

// projectChildCollections is every collection that holds project-scoped
// data keyed directly by `project_id`. The cascade fans out one
// DeleteMany per collection. Adding a new project-scoped collection
// requires adding it here AND to the integration test seed — keep the
// two in sync, otherwise project deletion silently leaks rows.
//
// `feedback` is intentionally absent: it's keyed by `discovery_id`,
// not project_id, and is handled separately via a two-step query.
var projectChildCollections = []string{
	"discoveries",
	"discovery_runs",
	"project_context",
	"insights",
	"recommendations",
	"discovery_debug_logs",
	"ask_sessions",
	"ask_turns",       // commonmodels.CollectionAskTurns — data-Q&A turn log
	"ask_turn_events", // commonmodels.CollectionAskTurnEvents
	"search_history",
	"bookmark_lists",
	"bookmarks",
	"read_marks",
	"project_schema_index_progress",
	"project_schema_cache",
	"project_schema_index_logs",
	"project_schema_index_runs", // durable per-datasource index-run history, keyed by project_id
	"project_schema_edits",      // durable manual schema-edit audit trail, keyed by project_id
	"llm_model_windows",         // agent-written self-calibrated context windows, keyed by project_id
	"discovery_questions",       // agent-written clarifying questions + analyst answers, keyed by project_id
	// Exploration checkpoints. The TTL would reclaim them eventually, but
	// leaving them until then keeps the agent's boot-time orphan sweep
	// treating the deleted project's run as resumable — so it holds that
	// run's per-run Qdrant collection open too, for a project that no
	// longer exists.
	"discovery_checkpoints",
	// Per-area analysis checkpoints, the sibling of the exploration rows
	// above. They leak for the same reason and one worse: an area checkpoint
	// holds the area's whole analysis prompt and response and its validation
	// evidence, so leaving them until the retention TTL keeps a deleted
	// project's reasoning on disk long after the project is gone.
	"discovery_analysis_checkpoints",
	// The two finer checkpoint seams, which leak for the same reasons: a
	// draft holds an unfinished area's whole analysis prompt, response and
	// insights, and the recommendation checkpoint holds the run's generated
	// recommendations and their validation evidence.
	"discovery_analysis_drafts",
	"discovery_recommendation_checkpoints",
	// The Discovery Ledger. All of these are keyed by project_id and none of
	// them were in this list, so deleting a project left its whole
	// investigation behind — the coverage map, every durable finding, every
	// open thread and every pack proposal. The learnings collection is new;
	// the other four have leaked since the ledger shipped.
	"discovery_ledger",
	"discovery_ledger_findings",
	"discovery_ledger_tasks",
	"discovery_ledger_learnings",
	"discovery_pack_proposals",
	// The structure each datasource's index was built from, and the record of
	// every change detected in it. Neither carries a TTL — the fingerprint
	// deliberately outlives the cache it describes, and the change records are
	// the durable evidence a review reads — so the project delete is the only
	// thing that reclaims either.
	"project_schema_fingerprints",
	"project_schema_changes",
}

// DeleteCascade removes every Mongo row owned by a project, then the
// project doc itself. Returns nil when the project (and any leftover
// children) are gone — idempotent on a project that's already deleted
// because every step is a DeleteMany / DeleteOne with no row-count
// requirement except the final project doc.
//
// Failure model: best-effort within the cascade. The first child
// delete that errors aborts the rest and returns the error wrapped
// with the failing collection name — the caller can retry safely
// since each step is idempotent. The project doc is deleted LAST so
// a partial cascade leaves the user's view intact (they can re-issue
// delete and finish what didn't land).
//
// Caller must already have:
//   - dropped the Qdrant collection (handled in handler)
//   - swept project secrets via the optional secrets.ProjectDeleter (handler)
//   - confirmed no schema-indexing run is in flight (handler returns 409)
//
// Those live outside the repo because they touch trust boundaries
// (external services, IAM-audited paths) the repo shouldn't reach.
func (r *ProjectRepository) DeleteCascade(ctx context.Context, id string) error {
	if id == "" {
		return fmt.Errorf("project id is required")
	}
	if r.db == nil {
		return fmt.Errorf("project repository not wired with DB; cannot cascade")
	}
	oid, err := primitive.ObjectIDFromHex(id)
	if err != nil {
		return fmt.Errorf("invalid project id %q: %w", id, err)
	}

	// Step 1: collect discovery ids so feedback can be cleaned up by
	// discovery_id without a join. We do this BEFORE deleting the
	// discoveries doc, otherwise feedback orphans.
	discCol := r.db.Collection("discoveries")
	cur, err := discCol.Find(ctx, bson.M{"project_id": id}, options.Find().SetProjection(bson.M{"_id": 1}))
	if err != nil {
		return fmt.Errorf("list discoveries for cascade: %w", err)
	}
	// Defer ensures the cursor closes even on a Decode error mid-loop.
	// The Close error is intentionally discarded — by the time Close
	// fires, we've either succeeded (and don't care about teardown) or
	// already returned an error we'd rather report.
	defer func() { _ = cur.Close(ctx) }()
	discoveryIDs := make([]string, 0)
	for cur.Next(ctx) {
		var doc struct {
			ID interface{} `bson:"_id"`
		}
		if err := cur.Decode(&doc); err != nil {
			return fmt.Errorf("decode discovery id: %w", err)
		}
		switch v := doc.ID.(type) {
		case primitive.ObjectID:
			discoveryIDs = append(discoveryIDs, v.Hex())
		case string:
			discoveryIDs = append(discoveryIDs, v)
		}
	}
	if err := cur.Err(); err != nil {
		return fmt.Errorf("iterate discoveries: %w", err)
	}

	// Step 2: feedback by discovery_id (only if there were discoveries).
	if len(discoveryIDs) > 0 {
		if _, err := r.db.Collection("feedback").DeleteMany(ctx, bson.M{"discovery_id": bson.M{"$in": discoveryIDs}}); err != nil {
			return fmt.Errorf("delete feedback: %w", err)
		}
	}

	// Step 3: each project-scoped collection.
	for _, name := range projectChildCollections {
		if _, err := r.db.Collection(name).DeleteMany(ctx, bson.M{"project_id": id}); err != nil {
			return fmt.Errorf("delete %s: %w", name, err)
		}
	}

	// Step 4: the project doc itself. If it was already deleted (race
	// or retry) we treat that as success — the goal is "no project
	// with this id exists", not "we performed the deletion".
	if _, err := r.col.DeleteOne(ctx, bson.M{"_id": oid}); err != nil {
		return fmt.Errorf("delete project doc: %w", err)
	}
	return nil
}

// Count returns the number of projects in the collection. Used by the
// cloud policy plugin's reconciliation loop to report ground-truth
// tenant counts to the control plane.
func (r *ProjectRepository) Count(ctx context.Context) (int, error) {
	n, err := r.col.CountDocuments(ctx, bson.M{})
	if err != nil {
		return 0, fmt.Errorf("count projects: %w", err)
	}
	return int(n), nil
}

// CountWithWarehouse returns the total number of configured data sources across
// all projects — the unit reconciled against data_sources_per_deployment. Each
// warehouse counts as one data source, mirroring Project.EffectiveWarehouses():
// a multi-warehouse project (populated `warehouses`) contributes len(warehouses);
// a legacy single-warehouse project (`warehouse.provider` set, empty
// `warehouses`) contributes 1; an unconfigured project contributes 0.
func (r *ProjectRepository) CountWithWarehouse(ctx context.Context) (int, error) {
	warehousesSize := bson.D{{Key: "$size", Value: bson.D{{Key: "$ifNull", Value: bson.A{"$warehouses", bson.A{}}}}}}
	legacyProviderEmpty := bson.D{{Key: "$eq", Value: bson.A{
		bson.D{{Key: "$ifNull", Value: bson.A{"$warehouse.provider", ""}}}, "",
	}}}
	// Per-doc: len(warehouses) when non-empty, else 1 if the legacy field is
	// configured, else 0.
	perDoc := bson.D{{Key: "$cond", Value: bson.A{
		bson.D{{Key: "$gt", Value: bson.A{warehousesSize, 0}}},
		warehousesSize,
		bson.D{{Key: "$cond", Value: bson.A{legacyProviderEmpty, 0, 1}}},
	}}}
	cursor, err := r.col.Aggregate(ctx, mongo.Pipeline{
		{{Key: "$group", Value: bson.D{
			{Key: "_id", Value: nil},
			{Key: "total", Value: bson.D{{Key: "$sum", Value: perDoc}}},
		}}},
	})
	if err != nil {
		return 0, fmt.Errorf("count data sources: %w", err)
	}
	defer func() { _ = cursor.Close(ctx) }()
	var rows []struct {
		Total int `bson:"total"`
	}
	if err := cursor.All(ctx, &rows); err != nil {
		return 0, fmt.Errorf("decode data-source count: %w", err)
	}
	if len(rows) == 0 {
		return 0, nil // no projects at all
	}
	return rows[0].Total, nil
}

func (r *ProjectRepository) EnsureIndexes(ctx context.Context) error {
	_, err := r.col.Indexes().CreateMany(ctx, []mongo.IndexModel{
		{Keys: bson.D{{Key: "created_at", Value: -1}}},
		{Keys: bson.D{{Key: "domain", Value: 1}}},
	})
	return err
}

// SetSchemaIndexStatus transitions a project through the indexing lifecycle
// (pending_indexing → indexing → ready | failed). Stamps
// schema_index_updated_at on success transitions so "last indexed" timers
// are accurate, and sets/clears schema_index_error on failed/ready.
//
// This is the only entry point that writes schema_index_status — handlers
// and the worker loop call it instead of hand-rolling UpdateOne. Prevents
// drift between lifecycle transitions.
// schemaReindexCleanupField is a transient boolean marker set on a project while
// a /reindex holds the "indexing" cleanup lock (BeginReindex) and cleared by the
// next status transition (SetSchemaIndexStatus / ClaimNextPendingIndex). It lets
// the boot-time stale sweep tell an abandoned re-index cleanup (must re-run the
// cache/Qdrant cleanup → park in needs_reindex) apart from a crashed worker run
// (safe to requeue to pending_indexing). Not surfaced on the API.
const schemaReindexCleanupField = "schema_reindex_cleanup"

// schemaIndexForceField is the transient marker a /reindex sets when the
// operator asked for a rebuild regardless of whether anything has changed. The
// worker reads it when it claims the run and the run's terminal transition
// clears it. See models.Project.SchemaIndexForce for why it lives here.
const schemaIndexForceField = "schema_index_force"

// RequestForcedReindex marks the project's next index run as forced.
//
// Called by /reindex while it holds the project in the "indexing" cleanup lock,
// so no worker can claim the run between this write and the hand-off. Separate
// from SetSchemaIndexStatus because it is not a lifecycle transition: the
// status moves to pending_indexing either way, and this says something about
// the run that is about to start rather than about where the project is.
func (r *ProjectRepository) RequestForcedReindex(ctx context.Context, id string) error {
	oid, err := primitive.ObjectIDFromHex(id)
	if err != nil {
		return fmt.Errorf("invalid project id %q: %w", id, err)
	}
	res, err := r.col.UpdateOne(ctx, bson.M{"_id": oid}, bson.M{
		"$set": bson.M{schemaIndexForceField: true, "updated_at": time.Now().UTC()},
	})
	if err != nil {
		return fmt.Errorf("request forced reindex: %w", err)
	}
	if res.MatchedCount == 0 {
		return fmt.Errorf("project not found")
	}
	return nil
}

func (r *ProjectRepository) SetSchemaIndexStatus(ctx context.Context, id, status, errMsg string) error {
	if !isValidSchemaIndexStatus(status) {
		return fmt.Errorf("invalid schema_index_status: %q", status)
	}
	oid, err := primitive.ObjectIDFromHex(id)
	if err != nil {
		return fmt.Errorf("invalid project id %q: %w", id, err)
	}

	now := time.Now().UTC()
	set := bson.M{
		"schema_index_status": status,
		"updated_at":          now,
	}
	// Only stamp `schema_index_updated_at` on terminal success. Failure keeps
	// the prior timestamp so the UI can still show "last indexed 3h ago"
	// while the current attempt is in failed state.
	if status == models.SchemaIndexStatusReady {
		set["schema_index_updated_at"] = now
	}

	update := bson.M{"$set": set}
	// Any explicit status transition clears the transient re-index cleanup marker
	// (set by BeginReindex): once we leave the cleanup lock — successfully to
	// pending_indexing, or on failure to needs_reindex — the row is no longer an
	// in-progress cleanup, so the boot-time stale sweep must treat a later
	// "indexing" row as an ordinary worker run.
	unset := bson.M{schemaReindexCleanupField: ""}
	switch status {
	case models.SchemaIndexStatusFailed:
		update["$set"].(bson.M)["schema_index_error"] = errMsg
	case models.SchemaIndexStatusReady, models.SchemaIndexStatusPendingIndexing, models.SchemaIndexStatusIndexing:
		// Entering a non-failed state → clear any prior error message so the
		// UI doesn't show a stale banner.
		unset["schema_index_error"] = ""
	}
	// A forced-rebuild request is consumed by the run it was made for, so it is
	// cleared when that run SETTLES and not on the way into one.
	//
	// pending_indexing and indexing are the two states a request has to
	// survive: /reindex sets the marker and then moves the project to
	// pending_indexing, and the worker claims it into indexing before reading
	// it. Clearing on either would drop the request between being made and
	// being read. needs_reindex settles it too — the cleanup failed and the
	// run never started, so the operator is being asked to press the button
	// again and will make the request again with it.
	switch status {
	case models.SchemaIndexStatusReady,
		models.SchemaIndexStatusFailed,
		models.SchemaIndexStatusCancelled,
		models.SchemaIndexStatusNeedsReindex:
		unset[schemaIndexForceField] = ""
	}
	update["$unset"] = unset

	res, err := r.col.UpdateOne(ctx, bson.M{"_id": oid}, update)
	if err != nil {
		return fmt.Errorf("set schema_index_status: %w", err)
	}
	if res.MatchedCount == 0 {
		return fmt.Errorf("project not found")
	}
	return nil
}

// BeginReindex atomically and EXCLUSIVELY claims a project for a re-index by
// transitioning it into "indexing" — the lock state held during the re-index's
// destructive cleanup (cache invalidation + Qdrant drop). Using "indexing" as
// the lock makes the claim mutually exclusive with everything that could
// otherwise race the cleanup:
//   - a concurrent /reindex: the loser's BeginReindex sees a *fresh* "indexing"
//     row and matches nothing → false (the handler returns 409). Excluding only,
//     say, needs_reindex would let two overlapping re-indexes both claim
//     (needs_reindex is also the idle "cache cleared, click Re-index" state, so
//     it can't be excluded) and both run cleanup — the classic double-owner race.
//   - the indexing worker: it only claims pending_indexing projects
//     (ClaimNextPendingIndex), so while this lock is held it cannot start a run.
//
// It DOES claim a *stale* "indexing" row — one whose updated_at is older than
// staleIndexingBefore — so a project left stuck by a crash (or an abandoned
// cleanup lock) stays recoverable via /reindex rather than only via the
// boot-time stale sweep. The caller must first confirm no live worker is running
// (IsRunning); a live run bumps updated_at, but a long quiet phase might not, so
// the staleness cutoff alone is not a safe "is it running" test.
//
// The handler flips the lock to pending_indexing when cleanup succeeds (handing
// the rebuild to the worker) or back to needs_reindex on a cleanup failure
// (retryable). Returns:
//   - (true, nil)  locked; the caller owns the cleanup.
//   - (false, nil) another re-index's cleanup is in progress (fresh "indexing")
//     or the project no longer exists — the /reindex handler has already
//     confirmed the project exists, so it treats false as "in progress".
func (r *ProjectRepository) BeginReindex(ctx context.Context, id string, staleIndexingBefore time.Time) (bool, error) {
	oid, err := primitive.ObjectIDFromHex(id)
	if err != nil {
		return false, fmt.Errorf("invalid project id %q: %w", id, err)
	}
	filter := bson.M{
		"_id": oid,
		"$or": bson.A{
			// Any non-indexing status is claimable (ready / failed / needs_reindex
			// / pending / cancelled).
			bson.M{"schema_index_status": bson.M{"$ne": models.SchemaIndexStatusIndexing}},
			// A stale "indexing" row — a crashed run or abandoned cleanup lock with
			// no live worker — is reclaimable; a fresh one (a live cleanup) is not.
			bson.M{
				"schema_index_status": models.SchemaIndexStatusIndexing,
				"updated_at":          bson.M{"$lt": staleIndexingBefore},
			},
		},
	}
	update := bson.M{
		"$set": bson.M{
			"schema_index_status":     models.SchemaIndexStatusIndexing,
			"updated_at":              time.Now().UTC(),
			schemaReindexCleanupField: true, // mark this "indexing" row as a re-index cleanup lock
		},
		"$unset": bson.M{"schema_index_error": ""},
	}
	res, err := r.col.UpdateOne(ctx, filter, update)
	if err != nil {
		return false, fmt.Errorf("begin reindex: %w", err)
	}
	return res.MatchedCount == 1, nil
}

// ResetStaleIndexingProjects flips projects stuck in "indexing" back to
// "pending_indexing" when their updated_at is older than staleAfter.
// Covers the crash-recovery case: the API died mid-run, the agent
// subprocess is gone, and Mongo still says "indexing" forever. Runs
// once on API boot. Returns the number of rows reset.
//
// We use updated_at (which the progress-repo path bumps on every
// IncrementDone) rather than started_at so a genuinely long FINPORT
// rebuild (~6 min) never trips this.
func (r *ProjectRepository) ResetStaleIndexingProjects(ctx context.Context, staleAfter time.Duration) (int, error) {
	cutoff := time.Now().UTC().Add(-staleAfter)
	now := time.Now().UTC()

	// An abandoned /reindex cleanup lock (marker set) must NOT be requeued to
	// pending_indexing: its cache invalidation / Qdrant drop never ran, so a
	// worker would reuse the un-invalidated cache and skip the re-index. Park it
	// in needs_reindex so an explicit re-index performs the Model B cleanup, and
	// clear the marker.
	cleanupRes, err := r.col.UpdateMany(ctx, bson.M{
		"schema_index_status":     models.SchemaIndexStatusIndexing,
		"updated_at":              bson.M{"$lt": cutoff},
		schemaReindexCleanupField: true,
	}, bson.M{
		"$set": bson.M{
			"schema_index_status": models.SchemaIndexStatusNeedsReindex,
			"schema_index_error":  "re-index was interrupted before it finished (process crash or shutdown) — click Re-index to rebuild",
			"updated_at":          now,
		},
		"$unset": bson.M{schemaReindexCleanupField: ""},
	})
	if err != nil {
		return 0, fmt.Errorf("reset stale reindex cleanup locks: %w", err)
	}

	// An ordinary crashed worker run (no marker) is safe to requeue — the worker
	// resumes with the cache it already has (or rediscovers on a cache miss).
	runRes, err := r.col.UpdateMany(ctx, bson.M{
		"schema_index_status":     models.SchemaIndexStatusIndexing,
		"updated_at":              bson.M{"$lt": cutoff},
		schemaReindexCleanupField: bson.M{"$ne": true},
	}, bson.M{
		"$set": bson.M{
			"schema_index_status": models.SchemaIndexStatusPendingIndexing,
			"schema_index_error":  "previous indexing run did not complete (process crash or shutdown) — re-queued",
			"updated_at":          now,
		},
	})
	if err != nil {
		return 0, fmt.Errorf("reset stale indexing projects: %w", err)
	}
	return int(cleanupRes.ModifiedCount + runRes.ModifiedCount), nil
}

// ClaimNextPendingIndex atomically picks one project in
// pending_indexing state and transitions it to indexing, so the
// single-node worker loop can safely poll without racing against a user
// clicking "Re-index" at the same moment. Returns (nil, nil) when nothing
// is pending.
func (r *ProjectRepository) ClaimNextPendingIndex(ctx context.Context) (*models.Project, error) {
	now := time.Now().UTC()
	filter := bson.M{"schema_index_status": models.SchemaIndexStatusPendingIndexing}
	update := bson.M{
		"$set": bson.M{
			"schema_index_status": models.SchemaIndexStatusIndexing,
			"updated_at":          now,
		},
		// Clear the error and (defensively) the re-index cleanup marker: this
		// "indexing" row is a genuine worker run, so the stale sweep must requeue
		// it, not park it.
		//
		// The forced-rebuild marker is deliberately NOT cleared here: this is
		// the read that consumes it, and the returned document is where the
		// worker finds it. It is cleared when the run settles.
		"$unset": bson.M{"schema_index_error": "", schemaReindexCleanupField: ""},
	}
	opts := options.FindOneAndUpdate().
		SetReturnDocument(options.After).
		SetSort(bson.D{{Key: "updated_at", Value: 1}}) // FIFO: oldest pending first

	var p models.Project
	if err := r.col.FindOneAndUpdate(ctx, filter, update, opts).Decode(&p); err != nil {
		if err == mongo.ErrNoDocuments {
			return nil, nil
		}
		return nil, fmt.Errorf("claim next pending index: %w", err)
	}
	return &p, nil
}

func isValidSchemaIndexStatus(s string) bool {
	switch s {
	case models.SchemaIndexStatusPendingIndexing,
		models.SchemaIndexStatusIndexing,
		models.SchemaIndexStatusReady,
		models.SchemaIndexStatusFailed,
		models.SchemaIndexStatusCancelled,
		models.SchemaIndexStatusNeedsReindex:
		return true
	}
	return false
}

// --- Discovery Repository ---

type DiscoveryRepository struct {
	col *mongo.Collection
}

func NewDiscoveryRepository(db *DB) *DiscoveryRepository {
	return &DiscoveryRepository{col: db.Collection("discoveries")}
}

// HasResultForRun reports whether a discovery is stored against this run.
//
// The run document's own discovery_id cannot answer this. BeginResume clears
// it, so a run that saved a partial result (an analysis failure, the outer
// duration cap) and was then resumed has an empty pointer while the earlier
// discovery is still here under its run_id — and a resume that fails before
// saving a replacement leaves it that way. Asking the discoveries collection
// is the only way to know whether discarding the run would orphan a result.
func (r *DiscoveryRepository) HasResultForRun(ctx context.Context, runID string) (bool, error) {
	if runID == "" {
		return false, nil
	}
	n, err := r.col.CountDocuments(ctx, bson.M{"run_id": runID}, options.Count().SetLimit(1))
	if err != nil {
		return false, fmt.Errorf("count discoveries for run %s: %w", runID, err)
	}
	return n > 0, nil
}

func (r *DiscoveryRepository) GetByID(ctx context.Context, id string) (*models.DiscoveryResult, error) {
	oid, err := primitive.ObjectIDFromHex(id)
	if err != nil {
		return nil, nil
	}

	var result models.DiscoveryResult
	if err := r.col.FindOne(ctx, bson.M{"_id": oid}).Decode(&result); err != nil {
		if err == mongo.ErrNoDocuments {
			return nil, nil
		}
		return nil, err
	}
	return &result, nil
}

func (r *DiscoveryRepository) GetLatest(ctx context.Context, projectID string) (*models.DiscoveryResult, error) {
	filter := bson.M{"project_id": projectID}
	opts := options.FindOne().SetSort(bson.D{{Key: "discovery_date", Value: -1}})

	var result models.DiscoveryResult
	if err := r.col.FindOne(ctx, filter, opts).Decode(&result); err != nil {
		if err == mongo.ErrNoDocuments {
			return nil, nil
		}
		return nil, fmt.Errorf("find discovery: %w", err)
	}
	return &result, nil
}

func (r *DiscoveryRepository) GetByDate(ctx context.Context, projectID string, date time.Time) (*models.DiscoveryResult, error) {
	startOfDay := time.Date(date.Year(), date.Month(), date.Day(), 0, 0, 0, 0, date.Location())
	endOfDay := startOfDay.Add(24 * time.Hour)

	filter := bson.M{
		"project_id":     projectID,
		"discovery_date": bson.M{"$gte": startOfDay, "$lt": endOfDay},
	}

	var result models.DiscoveryResult
	if err := r.col.FindOne(ctx, filter).Decode(&result); err != nil {
		if err == mongo.ErrNoDocuments {
			return nil, nil
		}
		return nil, fmt.Errorf("find discovery: %w", err)
	}
	return &result, nil
}

func (r *DiscoveryRepository) List(ctx context.Context, projectID string, limit int) ([]*models.DiscoveryResult, error) {
	if limit <= 0 {
		limit = 30
	}

	filter := bson.M{"project_id": projectID}
	// No need to project log fields out — they live in their own
	// collections now (see services/api/database/discovery_log_repo.go).
	opts := options.Find().
		SetSort(bson.D{{Key: "discovery_date", Value: -1}}).
		SetLimit(int64(limit))

	cursor, err := r.col.Find(ctx, filter, opts)
	if err != nil {
		return nil, fmt.Errorf("list discoveries: %w", err)
	}
	defer cursor.Close(ctx)

	results := make([]*models.DiscoveryResult, 0)
	if err := cursor.All(ctx, &results); err != nil {
		return nil, fmt.Errorf("decode discoveries: %w", err)
	}
	return results, nil
}
