package database

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"time"

	"github.com/decisionbox-io/decisionbox/libs/go-common/config"
	apilog "github.com/decisionbox-io/decisionbox/services/api/internal/log"
	"github.com/decisionbox-io/decisionbox/services/api/models"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

// Retention of an idle schema cache.
const (
	// schemaCacheIdleTTLIndexName is fixed so a changed retention is
	// recognisable as the SAME index with different options — which is what
	// lets EnsureIndexes recreate it — rather than as a second, unrelated TTL
	// reaping the collection on its own schedule.
	schemaCacheIdleTTLIndexName = "ttl_schema_cache_idle"

	// schemaCacheIdleRetentionEnv configures how long an UNUSED cache
	// survives. The clock is last_used_at, so it only ever runs on a project
	// nothing has asked anything of: a project in daily use never reaches it.
	//
	// An env var rather than a constant because what counts as abandoned is a
	// deployment's call. A single-tenant install with a handful of projects
	// pays almost nothing to keep every cache indefinitely, while a large
	// multi-tenant one reclaims real storage by retiring the caches of
	// projects nobody has opened in months.
	schemaCacheIdleRetentionEnv = "SCHEMA_CACHE_IDLE_RETENTION"

	// defaultSchemaCacheIdleRetention is 30 days — comfortably longer than
	// any plausible gap between two runs of a project that is still in use,
	// including one discovered quarterly by someone who took a long holiday
	// in between.
	defaultSchemaCacheIdleRetention = 720 * time.Hour
)

// schemaCacheWarehouseCond scopes a schema-cache query to one warehouse. The
// default/primary warehouse (empty id or "default") also matches rows written
// before warehouse_id existed (missing field / "" / null) so single-warehouse
// caches keep resolving; a named secondary warehouse matches its id exactly.
// Mirrors the agent-side write path's per-warehouse scoping.
func schemaCacheWarehouseCond(warehouseID string) interface{} {
	if warehouseID == "" || warehouseID == models.DefaultWarehouseID {
		return bson.M{"$in": bson.A{models.DefaultWarehouseID, "", nil}}
	}
	return warehouseID
}

// SchemaCacheEntry is the on-disk shape of a project_schema_cache row —
// mirror of the agent-side database.SchemaCacheEntry (the agent writes these
// during indexing). SchemaKey is the qualified table name (e.g. "dbo.orders");
// Schema carries the columns + sample metadata. Kept in lockstep with the
// agent definition; a drift silently drops fields on decode.
type SchemaCacheEntry struct {
	ProjectID     string             `bson:"project_id"`
	WarehouseID   string             `bson:"warehouse_id"`
	WarehouseHash string             `bson:"warehouse_hash"`
	SchemaKey     string             `bson:"schema_key"`
	Schema        models.TableSchema `bson:"schema"`
	CachedAt      time.Time          `bson:"cached_at"`

	// LastUsedAt is when a run last NEEDED this row, which is a different
	// question from when it was indexed and is the one the retention TTL
	// answers. The agent stamps it on write and slides it on each use; the
	// API never writes it, and nothing here reads it — it is carried so a
	// decode of this shape does not silently drop the field that decides
	// whether the row survives.
	LastUsedAt time.Time `bson:"last_used_at"`
}

// SchemaCacheRepository provides the API-side surface for the
// project_schema_cache collection. The agent owns bulk Find/Save (those run
// inside the index-schema subprocess); the API needs to drop rows when the
// user clicks "Clear schema cache", list what's indexed, and — for the schema
// editor — read one table's full schema and apply single-row column removals /
// table deletions.
//
// It also owns the collection's retention index (EnsureIndexes), because the
// API is the process that provisions indexes at boot and the expiry is a
// deployment setting rather than a constant.
type SchemaCacheRepository struct {
	col *mongo.Collection
	// idleRetention is how long a cache nothing has used survives; see
	// EnsureIndexes, which is what applies it.
	idleRetention time.Duration
}

// NewSchemaCacheRepository wires the repo against project_schema_cache.
// Collection name must stay in sync with the agent-side
// CollectionSchemaCache constant and the index definition in init.go.
func NewSchemaCacheRepository(db *DB) *SchemaCacheRepository {
	return &SchemaCacheRepository{
		col:           db.Collection("project_schema_cache"),
		idleRetention: schemaCacheIdleRetention(),
	}
}

// schemaCacheIdleRetention resolves the configured lifetime of an unused
// cache. Resolved once per repository, at construction, and applied to the
// index by EnsureIndexes — so a change takes effect on the next API boot.
//
// A non-positive value falls back to the default instead of being honoured.
// Mongo reads expireAfterSeconds 0 as "expire at the instant in the field",
// which would delete every schema cache in the deployment on the next reaper
// pass — the opposite of what anyone writing 0 or a negative duration means
// by it, and not a mistake worth letting a deployment make.
func schemaCacheIdleRetention() time.Duration {
	retention := config.GetEnvAsDuration(schemaCacheIdleRetentionEnv, defaultSchemaCacheIdleRetention)
	if retention <= 0 {
		return defaultSchemaCacheIdleRetention
	}
	return retention
}

// IdleRetention reports the configured lifetime of an unused cache. Exposed
// for the startup log line and the test that asserts the TTL matches it.
func (r *SchemaCacheRepository) IdleRetention() time.Duration { return r.idleRetention }

// EnsureIndexes applies the idle retention: a TTL on last_used_at, which the
// agent stamps when it writes a datasource's cache and slides whenever a run
// reads it. A project in use therefore never reaches the expiry, and one
// nobody has asked anything of for IdleRetention() has its cache reclaimed.
//
// It lives here rather than in the declarative index table because the expiry
// is configuration, and Mongo will not change an existing index's options in
// place: a deployment that edits SCHEMA_CACHE_IDLE_RETENTION would fail every
// boot on IndexOptionsConflict instead of taking the new value. So a conflict
// is recognised and answered by dropping the index and creating it again —
// the dance DiscoveryCheckpointRepository.EnsureIndexes already does for
// DISCOVERY_CHECKPOINT_RETENTION. Any other failure is returned and fails the
// boot: an API serving requests with no retention index is a storage leak
// nothing would report.
//
// Rows written before last_used_at existed are exempt from it until
// BackfillLastUsedAt dates them, which the boot runs next — a TTL index
// ignores a document whose field is missing.
func (r *SchemaCacheRepository) EnsureIndexes(ctx context.Context) error {
	ttl := mongo.IndexModel{
		Keys: bson.D{{Key: "last_used_at", Value: 1}},
		Options: options.Index().
			SetName(schemaCacheIdleTTLIndexName).
			SetExpireAfterSeconds(int32(r.idleRetention.Seconds())),
	}
	_, err := r.col.Indexes().CreateOne(ctx, ttl)
	if err == nil {
		return nil
	}
	if !isIndexOptionsConflict(err) {
		return fmt.Errorf("ensure schema cache idle TTL index: %w", err)
	}

	apilog.WithFields(apilog.Fields{
		"index":     schemaCacheIdleTTLIndexName,
		"retention": r.idleRetention.String(),
	}).Info("Schema cache idle retention changed; recreating the TTL index")
	// Either of the next two commands can fail because another replica of the
	// same release is applying the same setting: the index can already be
	// gone when this one drops it, and Mongo aborts an index build whose
	// index is dropped under it. Neither means this boot got it wrong, so
	// both are judged on the state they leave rather than on whether this
	// process's own command landed.
	if _, err := r.col.Indexes().DropOne(ctx, schemaCacheIdleTTLIndexName); err != nil && !isIndexNotFound(err) {
		return r.idleTTLSettledBy(ctx, fmt.Errorf("drop schema cache idle TTL index before recreating it at %s: %w", r.idleRetention, err))
	}
	if _, err := r.col.Indexes().CreateOne(ctx, ttl); err != nil {
		return r.idleTTLSettledBy(ctx, fmt.Errorf("recreate schema cache idle TTL index at %s: %w", r.idleRetention, err))
	}
	return nil
}

// idleTTLSettledBy answers whether a failed reconciliation still left the
// retention this process wanted on the index. If it did, the boot is correct
// — what this process was trying to achieve has been achieved, by whichever
// replica got there — and cause is swallowed. If it did not, cause is the
// failure it looks like and the boot fails on it.
//
// This is deliberately not a retry loop. The contract is the state of the
// index, not the success of two particular commands, and a boot that cannot
// confirm the state should fail loudly and be restarted rather than spin.
func (r *SchemaCacheRepository) idleTTLSettledBy(ctx context.Context, cause error) error {
	want := int32(r.idleRetention.Seconds())
	specs, err := r.col.Indexes().ListSpecifications(ctx)
	if err != nil {
		return cause
	}
	for _, spec := range specs {
		if spec == nil || spec.Name != schemaCacheIdleTTLIndexName {
			continue
		}
		if spec.ExpireAfterSeconds != nil && *spec.ExpireAfterSeconds == want {
			apilog.WithFields(apilog.Fields{
				"index":     schemaCacheIdleTTLIndexName,
				"retention": r.idleRetention.String(),
			}).Info("Schema cache idle retention was applied by another process; continuing")
			return nil
		}
	}
	return cause
}

// BackfillLastUsedAt gives every row written before last_used_at existed the
// only honest value available for it: the time it was indexed. A row indexed
// then never read since has been idle since it was indexed, so cached_at IS
// its last-used time, and dating it from the upgrade instead would hand an
// abandoned project a fresh lease. Without it such a row is exempt from the
// retention for good, because a TTL index ignores a document whose field is
// missing.
//
// Run AFTER EnsureIndexes, and not inside it, for two reasons. The index is
// what makes the "which rows are unstamped" question an index seek rather
// than a walk over documents that each carry sample data — so on every boot
// after the migration this costs a single lookup that finds nothing. And the
// one boot that does the work is a write over every cached row, which has no
// business sharing the deadline the index creations run under: a deployment
// large enough for it to take a while would fail to come up at all, rather
// than come up slowly once.
//
// Idempotent and self-retiring: after it has run nothing matches it, and
// every row written from here on is stamped on the way in. A run cut short
// leaves the rows it did stamp stamped, and the next boot finishes the job.
func (r *SchemaCacheRepository) BackfillLastUsedAt(ctx context.Context) error {
	unstamped := bson.M{"last_used_at": bson.M{"$exists": false}}

	// The cheap question first, so the steady state is a lookup and not an
	// UpdateMany that matches nothing.
	err := r.col.FindOne(ctx, unstamped, options.FindOne().SetProjection(bson.M{"_id": 1})).Err()
	if errors.Is(err, mongo.ErrNoDocuments) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("look for undated schema cache rows: %w", err)
	}

	res, err := r.col.UpdateMany(ctx, unstamped,
		mongo.Pipeline{{{Key: "$set", Value: bson.M{"last_used_at": "$cached_at"}}}},
	)
	if err != nil {
		return fmt.Errorf("date undated schema cache rows: %w", err)
	}
	if res.ModifiedCount > 0 {
		apilog.WithField("rows", res.ModifiedCount).
			Info("Dated pre-existing schema cache rows from their index time for the idle retention")
	}
	return nil
}

// Invalidate drops every cached schema row for a project so the next
// indexing run skips the cache and rediscovers from the warehouse.
// Idempotent — a no-op when nothing is cached.
func (r *SchemaCacheRepository) Invalidate(ctx context.Context, projectID string) error {
	if projectID == "" {
		return errors.New("projectID is required")
	}
	if _, err := r.col.DeleteMany(ctx, bson.M{"project_id": projectID}); err != nil {
		return fmt.Errorf("schema cache invalidate: %w", err)
	}
	return nil
}

// ListTables returns the distinct cached schema_key values for one of a
// project's warehouses, sorted ascending. Each schema_key is the qualified table
// name the agent stored — typically "<dataset>.<table>" for BigQuery,
// "<schema>.<table>" for Postgres / Redshift / Snowflake / Databricks,
// or "<schema>.<table>" (e.g. "dbo.orders") for MSSQL — i.e. whatever
// the warehouse provider chose to canonicalise on. Empty slice (not
// nil) when the cache is empty so JSON marshals it as `[]`. Read-only
// — the agent owns writes; this method exists so dashboard pages
// (the discovery scope picker, table-filter UIs, and similar) can
// show what the agent actually sees without reaching into the
// warehouse driver.
//
// warehouseID scopes the listing to one datasource (multi-warehouse): the
// dashboard's discovery-scope picker must show only the tables the discovery run
// can reach (the primary warehouse), not every warehouse indexed into the shared
// cache. The default/primary matches legacy rows written before warehouse_id
// existed; a named secondary matches its id exactly.
func (r *SchemaCacheRepository) ListTables(ctx context.Context, projectID, warehouseID string) ([]string, error) {
	if projectID == "" {
		return nil, errors.New("projectID is required")
	}
	values, err := r.col.Distinct(ctx, "schema_key", bson.M{
		"project_id":   projectID,
		"warehouse_id": schemaCacheWarehouseCond(warehouseID),
	})
	if err != nil {
		return nil, fmt.Errorf("schema cache list tables: %w", err)
	}
	out := make([]string, 0, len(values))
	for _, v := range values {
		if s, ok := v.(string); ok && s != "" {
			out = append(out, s)
		}
	}
	sort.Strings(out)
	return out, nil
}

// ListEntries returns the cached schema rows (columns, not just the table name)
// for one of a project's warehouses, sorted by schema_key ascending. Backs the
// schema editor's browse view, which shows each table's columns + blurb.
// schema.sample_data is projected OUT — it can be many MB across a wide / ERP
// warehouse, the browse view never shows it, and pulling it for every table
// just to render the list would balloon the query. The single-table edit path
// uses GetEntry, which keeps sample_data (needed to strip a removed column's
// values). Empty (non-nil) slice when nothing is cached.
func (r *SchemaCacheRepository) ListEntries(ctx context.Context, projectID, warehouseID string) ([]SchemaCacheEntry, error) {
	if projectID == "" {
		return nil, errors.New("projectID is required")
	}
	opts := options.Find().
		SetSort(bson.D{{Key: "schema_key", Value: 1}}).
		SetProjection(bson.M{"schema.sample_data": 0})
	cur, err := r.col.Find(ctx, bson.M{
		"project_id":   projectID,
		"warehouse_id": schemaCacheWarehouseCond(warehouseID),
	}, opts)
	if err != nil {
		return nil, fmt.Errorf("schema cache list entries: %w", err)
	}
	defer func() { _ = cur.Close(ctx) }()
	entries := make([]SchemaCacheEntry, 0)
	if err := cur.All(ctx, &entries); err != nil {
		return nil, fmt.Errorf("decode schema cache entries: %w", err)
	}
	return entries, nil
}

// GetEntry returns a single cached table (by qualified schema_key) for one
// warehouse, or (nil, nil) when it isn't cached. schemaKey is the qualified
// name the agent stored (e.g. "dbo.orders").
func (r *SchemaCacheRepository) GetEntry(ctx context.Context, projectID, warehouseID, schemaKey string) (*SchemaCacheEntry, error) {
	if projectID == "" || schemaKey == "" {
		return nil, errors.New("projectID and schemaKey are required")
	}
	var e SchemaCacheEntry
	err := r.col.FindOne(ctx, bson.M{
		"project_id":   projectID,
		"warehouse_id": schemaCacheWarehouseCond(warehouseID),
		"schema_key":   schemaKey,
	}).Decode(&e)
	if err != nil {
		if errors.Is(err, mongo.ErrNoDocuments) {
			return nil, nil
		}
		return nil, fmt.Errorf("schema cache get entry: %w", err)
	}
	return &e, nil
}

// UpdateColumns replaces a cached table's column set (and the derived
// key_columns / metrics / dimensions the caller narrowed to the surviving
// columns) so a manual column removal is reflected in what the discovery agent
// reads next run. sampleData is the cached sample rows already filtered to the
// kept columns — the removed column's *values* must be stripped here too, or
// the discovery / Ask schema provider (which surfaces SampleData as sample
// rows) would keep leaking the removed column's data until a cache rebuild.
// Returns mongo.ErrNoDocuments when the table isn't cached.
func (r *SchemaCacheRepository) UpdateColumns(ctx context.Context, projectID, warehouseID, schemaKey string, columns []models.ColumnInfo, keyColumns, metrics, dimensions []string, sampleData []map[string]interface{}) error {
	if projectID == "" || schemaKey == "" {
		return errors.New("projectID and schemaKey are required")
	}
	res, err := r.col.UpdateOne(ctx, bson.M{
		"project_id":   projectID,
		"warehouse_id": schemaCacheWarehouseCond(warehouseID),
		"schema_key":   schemaKey,
	}, bson.M{"$set": bson.M{
		"schema.columns":     columns,
		"schema.key_columns": keyColumns,
		"schema.metrics":     metrics,
		"schema.dimensions":  dimensions,
		"schema.sample_data": sampleData,
	}})
	if err != nil {
		return fmt.Errorf("schema cache update columns: %w", err)
	}
	if res.MatchedCount == 0 {
		return mongo.ErrNoDocuments
	}
	return nil
}

// DeleteTable removes one cached table (by qualified schema_key) for a
// warehouse so it no longer appears in the discovery agent's schema view.
// Returns mongo.ErrNoDocuments when the table isn't cached.
func (r *SchemaCacheRepository) DeleteTable(ctx context.Context, projectID, warehouseID, schemaKey string) error {
	if projectID == "" || schemaKey == "" {
		return errors.New("projectID and schemaKey are required")
	}
	res, err := r.col.DeleteOne(ctx, bson.M{
		"project_id":   projectID,
		"warehouse_id": schemaCacheWarehouseCond(warehouseID),
		"schema_key":   schemaKey,
	})
	if err != nil {
		return fmt.Errorf("schema cache delete table: %w", err)
	}
	if res.DeletedCount == 0 {
		return mongo.ErrNoDocuments
	}
	return nil
}

// LastCachedAt returns the most recent cached_at timestamp across all
// rows for a project, or (zeroTime, nil) when the cache is empty for
// that project. The agent writes every row in a Save() with the same
// `now` value, so any single row's timestamp is the catalog-pass
// completion time — but we MAX over rows in case the cache spans more
// than one Save (concurrent agents would be a bug, but the query is
// cheap and safe).
func (r *SchemaCacheRepository) LastCachedAt(ctx context.Context, projectID string) (time.Time, error) {
	if projectID == "" {
		return time.Time{}, errors.New("projectID is required")
	}
	opts := options.FindOne().
		SetSort(bson.D{{Key: "cached_at", Value: -1}}).
		SetProjection(bson.M{"cached_at": 1, "_id": 0})
	var doc struct {
		CachedAt time.Time `bson:"cached_at"`
	}
	err := r.col.FindOne(ctx, bson.M{"project_id": projectID}, opts).Decode(&doc)
	if err != nil {
		if errors.Is(err, mongo.ErrNoDocuments) {
			return time.Time{}, nil
		}
		return time.Time{}, fmt.Errorf("schema cache last cached at: %w", err)
	}
	return doc.CachedAt, nil
}

// WarehouseCacheKey names one datasource AT one configuration: its id, and the
// hash of the warehouse config the rows were written under.
type WarehouseCacheKey struct {
	WarehouseID string
	ConfigHash  string
}

// CachedAtForConfigs returns the most recent cached_at among rows written for
// any of these (datasource, configuration) pairs, or zero when none exists.
//
// The hash is the point. Every other cached_at query here answers "has this
// project/datasource got rows", and rows written under a PREVIOUS warehouse
// configuration are still rows: changing a dataset list or a connection moves
// the config hash and nothing deletes the old entries, while the agent's own
// read (Find, keyed on project_id + warehouse_hash) sees none of them. So a
// readiness answer built on the other queries reports a cache that discovery
// cannot use — which is the class of lie the readiness field exists to stop.
//
// One query rather than one per datasource: a project page polls this every
// two seconds.
func (r *SchemaCacheRepository) CachedAtForConfigs(ctx context.Context, projectID string, keys []WarehouseCacheKey) (time.Time, error) {
	if projectID == "" {
		return time.Time{}, errors.New("projectID is required")
	}
	if len(keys) == 0 {
		return time.Time{}, nil
	}
	clauses := make(bson.A, 0, len(keys))
	for _, k := range keys {
		clauses = append(clauses, bson.M{
			"warehouse_id":   schemaCacheWarehouseCond(k.WarehouseID),
			"warehouse_hash": k.ConfigHash,
		})
	}
	opts := options.FindOne().
		SetSort(bson.D{{Key: "cached_at", Value: -1}}).
		SetProjection(bson.M{"cached_at": 1, "_id": 0})
	var doc struct {
		CachedAt time.Time `bson:"cached_at"`
	}
	err := r.col.FindOne(ctx, bson.M{"project_id": projectID, "$or": clauses}, opts).Decode(&doc)
	if err != nil {
		if errors.Is(err, mongo.ErrNoDocuments) {
			return time.Time{}, nil
		}
		return time.Time{}, fmt.Errorf("schema cache cached at for configs: %w", err)
	}
	return doc.CachedAt, nil
}

// DatasourceCachedAt returns the most recent cached_at for ONE of a project's
// warehouses (the last time that datasource's catalog was re-discovered), or
// zero when it has no cached rows. This is the exact cutoff for "which of a
// datasource's manual edits are still live": an edit is in the cache iff it was
// applied after that datasource was last written. It differs from LastCachedAt
// (a project-wide max, for the "Last cached: …" display) on a multi-warehouse
// project whose datasources were indexed at different times — using the
// project-wide max there would drop still-live edits on an older datasource. The
// default/primary warehouse also matches legacy rows written before warehouse_id
// existed (mirrors schemaCacheWarehouseCond).
func (r *SchemaCacheRepository) DatasourceCachedAt(ctx context.Context, projectID, warehouseID string) (time.Time, error) {
	if projectID == "" {
		return time.Time{}, errors.New("projectID is required")
	}
	opts := options.FindOne().
		SetSort(bson.D{{Key: "cached_at", Value: -1}}).
		SetProjection(bson.M{"cached_at": 1, "_id": 0})
	var doc struct {
		CachedAt time.Time `bson:"cached_at"`
	}
	err := r.col.FindOne(ctx, bson.M{
		"project_id":   projectID,
		"warehouse_id": schemaCacheWarehouseCond(warehouseID),
	}, opts).Decode(&doc)
	if err != nil {
		if errors.Is(err, mongo.ErrNoDocuments) {
			return time.Time{}, nil
		}
		return time.Time{}, fmt.Errorf("schema cache datasource cached at: %w", err)
	}
	return doc.CachedAt, nil
}
