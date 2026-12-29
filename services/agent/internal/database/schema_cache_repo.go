package database

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"time"
	"unicode/utf8"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

// SchemaCacheRepository persists discovered warehouse table schemas so a
// subsequent BuildIndex call can skip the expensive catalog pass when the
// warehouse config (datasets, filters, connection shape) hasn't changed.
//
// Keyed by (project_id, warehouse_hash). The hash covers every input that
// could change what discover_schemas returns — a mismatch invalidates the
// cache implicitly via query miss, so we never need an explicit
// invalidation path for config edits.
//
// Nothing here caps staleness. A cached schema is replaced when the config
// hash moves, when an operator re-indexes, and by a discovery run that finds
// it gone or out of date (see discovery.Orchestrator.loadDatasource); the one
// clock on it is the idle retention (SCHEMA_CACHE_IDLE_RETENTION, a TTL on
// last_used_at that Touch slides on every use), and that reclaims the cache of
// a project nobody uses rather than refreshing anybody's.
//
// One doc per (project, schema_key). We intentionally don't bundle into a
// single per-project doc: Mongo's 16 MB BSON cap would be at risk on
// ERP-scale warehouses (FINPORT-class, 1400+ tables), and a partial write
// on a crashed run still leaves the previous cache intact.
type SchemaCacheRepository struct {
	db *DB
}

func NewSchemaCacheRepository(db *DB) *SchemaCacheRepository {
	return &SchemaCacheRepository{db: db}
}

func (r *SchemaCacheRepository) col() *mongo.Collection {
	return r.db.Collection(CollectionSchemaCache)
}

// SchemaCacheEntry is the on-disk shape. SchemaKey matches the key shape
// that DiscoverSchemas returns (e.g. "dbo.orders").
type SchemaCacheEntry struct {
	ProjectID     string             `bson:"project_id"`
	WarehouseID   string             `bson:"warehouse_id"`
	WarehouseHash string             `bson:"warehouse_hash"`
	SchemaKey     string             `bson:"schema_key"`
	Schema        models.TableSchema `bson:"schema"`
	// CachedAt is when this row was INDEXED. It is what the dashboard shows
	// as "Last cached", and the cutoff the schema editor uses to decide which
	// manual edits are still live, so it must keep meaning that and must not
	// move when the row is merely read.
	CachedAt time.Time `bson:"cached_at"`
	// LastUsedAt is when a run last NEEDED this row — stamped here and slid
	// by Touch. The idle retention expires on this field, so the two are both
	// load-bearing and neither can stand in for the other: the clock has to
	// run from the last use, and the display and the edit cutoff have to run
	// from the last index.
	LastUsedAt time.Time `bson:"last_used_at"`
}

// warehouseIDCond builds the BSON condition that matches a warehouse id.
// The default/primary warehouse ("" or "default") also matches legacy
// rows written before warehouse_id existed (missing field / "" / null),
// so existing single-warehouse caches stay valid without a backfill.
func warehouseIDCond(warehouseID string) bson.M {
	if warehouseID == "" || warehouseID == models.DefaultWarehouseID {
		return bson.M{"$in": bson.A{models.DefaultWarehouseID, "", nil}}
	}
	return bson.M{"$eq": warehouseID}
}

// Find returns the cached schema map for (projectID, warehouseID,
// warehouseHash) or (nil, nil) if the cache is cold or was invalidated by
// a hash change. An empty result is indistinguishable from "no cache" —
// callers treat both the same and fall through to fresh discovery.
func (r *SchemaCacheRepository) Find(ctx context.Context, projectID, warehouseID, warehouseHash string) (map[string]models.TableSchema, error) {
	if projectID == "" {
		return nil, errors.New("projectID is required")
	}
	if warehouseHash == "" {
		return nil, errors.New("warehouseHash is required")
	}
	cur, err := r.col().Find(ctx, bson.M{
		"project_id":     projectID,
		"warehouse_id":   warehouseIDCond(warehouseID),
		"warehouse_hash": warehouseHash,
		// Catalog entries share this collection and are NOT table schemas.
		// Decoded as one, a catalog doc yields an entry under the empty key
		// and turns this map non-empty — which every consumer reads as
		// "tables are cached", so a source with no tables would be reported
		// as having one, blank, table. Table entries carry no entry_kind.
		"entry_kind": notCatalogCond(),
	})
	if err != nil {
		return nil, fmt.Errorf("schema cache find: %w", err)
	}
	defer cur.Close(ctx)

	out := make(map[string]models.TableSchema)
	for cur.Next(ctx) {
		var e SchemaCacheEntry
		if err := cur.Decode(&e); err != nil {
			return nil, fmt.Errorf("schema cache decode: %w", err)
		}
		out[e.SchemaKey] = e.Schema
	}
	if err := cur.Err(); err != nil {
		return nil, fmt.Errorf("schema cache cursor: %w", err)
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

// CachedKeys returns the set of table keys cached for this datasource at this
// configuration.
//
// A PROJECTION of the keys only, never the rows: a cached table carries its
// sample data, which on a wide warehouse dwarfs by orders of magnitude the few
// thousand short strings this question actually needs. The caller is asking
// "is the cache still all of what the index was built from?", and the answer is
// a set of names.
//
// Catalog rows are excluded, as in Find: a catalog-shaped datasource has one
// row rather than one per table, so it is checked for presence instead (see
// FindCatalog) and decoding it here would put an entry under the empty key.
//
// An empty set and no cache are the same answer and both come back as an empty
// map, because the caller treats them the same way: there is nothing here that
// the recorded structure describes, so rebuild.
func (r *SchemaCacheRepository) CachedKeys(ctx context.Context, projectID, warehouseID, warehouseHash string) (map[string]struct{}, error) {
	if projectID == "" {
		return nil, errors.New("projectID is required")
	}
	if warehouseHash == "" {
		return nil, errors.New("warehouseHash is required")
	}
	cur, err := r.col().Find(ctx, bson.M{
		"project_id":     projectID,
		"warehouse_id":   warehouseIDCond(warehouseID),
		"warehouse_hash": warehouseHash,
		"entry_kind":     notCatalogCond(),
	}, options.Find().SetProjection(bson.M{"schema_key": 1, "_id": 0}))
	if err != nil {
		return nil, fmt.Errorf("schema cache keys: %w", err)
	}
	defer cur.Close(ctx)

	keys := make(map[string]struct{})
	for cur.Next(ctx) {
		var row struct {
			SchemaKey string `bson:"schema_key"`
		}
		if err := cur.Decode(&row); err != nil {
			return nil, fmt.Errorf("schema cache key decode: %w", err)
		}
		if row.SchemaKey != "" {
			keys[row.SchemaKey] = struct{}{}
		}
	}
	if err := cur.Err(); err != nil {
		return nil, fmt.Errorf("schema cache key cursor: %w", err)
	}
	return keys, nil
}

// ColumnsFor returns the cached columns of the named tables, keyed by
// schema_key, for the tables that are cached.
//
// It answers "what did these tables look like last time?", which is what turns
// "this table changed" into "this column was retyped from INT64 to FLOAT64".
// The stored structure holds hashes only — deliberately, since a second copy
// of every column list would reach megabytes on a 200-column ERP warehouse —
// so the previous columns come from here, where they already are.
//
// Projected to the columns, and bounded by the caller to the tables that
// actually changed: the alternative, reading these rows whole, would pull their
// sample data for nothing.
//
// A key that is not cached is simply absent from the result. The caller must
// treat absence as "not known" rather than as "no columns" — the two are
// opposite answers, and a reaped cache produces the first.
func (r *SchemaCacheRepository) ColumnsFor(ctx context.Context, projectID, warehouseID, warehouseHash string, keys []string) (map[string][]models.ColumnInfo, error) {
	if projectID == "" {
		return nil, errors.New("projectID is required")
	}
	if warehouseHash == "" {
		return nil, errors.New("warehouseHash is required")
	}
	if len(keys) == 0 {
		return map[string][]models.ColumnInfo{}, nil
	}
	cur, err := r.col().Find(ctx, bson.M{
		"project_id":     projectID,
		"warehouse_id":   warehouseIDCond(warehouseID),
		"warehouse_hash": warehouseHash,
		"entry_kind":     notCatalogCond(),
		"schema_key":     bson.M{"$in": keys},
	}, options.Find().SetProjection(bson.M{"schema_key": 1, "schema.columns": 1, "_id": 0}))
	if err != nil {
		return nil, fmt.Errorf("schema cache columns: %w", err)
	}
	defer cur.Close(ctx)

	out := make(map[string][]models.ColumnInfo, len(keys))
	for cur.Next(ctx) {
		var row struct {
			SchemaKey string `bson:"schema_key"`
			Schema    struct {
				Columns []models.ColumnInfo `bson:"columns"`
			} `bson:"schema"`
		}
		if err := cur.Decode(&row); err != nil {
			return nil, fmt.Errorf("schema cache columns decode: %w", err)
		}
		if row.SchemaKey != "" {
			out[row.SchemaKey] = row.Schema.Columns
		}
	}
	if err := cur.Err(); err != nil {
		return nil, fmt.Errorf("schema cache columns cursor: %w", err)
	}
	return out, nil
}

// Save replaces the cached schemas for (projectID, warehouseID). Every
// prior row for THIS warehouse — including those tagged with a different
// hash — is dropped so stale schemas don't accumulate, but rows belonging
// to OTHER warehouses of the same project are left intact. (Scoping the
// wipe to the warehouse is load-bearing: the old whole-project
// DeleteMany({project_id}) would wipe a sibling warehouse's catalog the
// instant a second warehouse existed.) The idle retention reclaims the rows
// if the project is then abandoned — writing them counts as using them, so
// last_used_at is stamped here alongside cached_at.
//
// SampleData is the only unbounded field on a TableSchema — every
// other field has natural per-table caps (column count, dataset name,
// …). On data-warehouse-class MSSQL / BigQuery tables with VARCHAR(MAX),
// XML, JSON, or wide nested struct columns, a single SELECT TOP 5 *
// sample can run into multiple MB per row and trip Mongo's hard 16 MB
// BSON document limit. CapSampleData below caps row count and
// truncates per-value strings / bytes before insertion so a fat
// table's schema row stays well inside the limit while still
// preserving shape information for blurb generation and on-demand
// schema lookup.
func (r *SchemaCacheRepository) Save(ctx context.Context, projectID, warehouseID, warehouseHash string, schemas map[string]models.TableSchema) error {
	if projectID == "" {
		return errors.New("projectID is required")
	}
	if warehouseHash == "" {
		return errors.New("warehouseHash is required")
	}
	if len(schemas) == 0 {
		return nil
	}

	if warehouseID == "" {
		warehouseID = models.DefaultWarehouseID
	}
	if err := r.clearDatasourceCache(ctx, projectID, warehouseID); err != nil {
		return err
	}

	now := time.Now().UTC()
	docs := make([]interface{}, 0, len(schemas))
	for key, sch := range schemas {
		sch.SampleData = CapSampleData(sch.SampleData)
		docs = append(docs, SchemaCacheEntry{
			ProjectID:     projectID,
			WarehouseID:   warehouseID,
			WarehouseHash: warehouseHash,
			SchemaKey:     key,
			Schema:        sch,
			CachedAt:      now,
			LastUsedAt:    now,
		})
	}
	// Ordered=false so a single bad row doesn't abort the rest — the
	// cache is best-effort; a partial write just means a partial cache
	// hit next run.
	if _, err := r.col().InsertMany(ctx, docs, options.InsertMany().SetOrdered(false)); err != nil {
		return fmt.Errorf("schema cache save: %w", err)
	}
	return nil
}

// UpsertTables writes the named tables' rows and leaves the datasource's other
// rows alone, for a repair that re-read only the tables that changed.
//
// cached_at keeps the datasource's existing value rather than moving to now.
// The schema editor counts the manual edits made after the newest cached_at as
// the ones a re-index would lose, so one repaired row dated today would drop
// every live edit on the other tables from that count.
func (r *SchemaCacheRepository) UpsertTables(ctx context.Context, projectID, warehouseID, warehouseHash string, schemas map[string]models.TableSchema) error {
	if projectID == "" {
		return errors.New("projectID is required")
	}
	if warehouseHash == "" {
		return errors.New("warehouseHash is required")
	}
	if len(schemas) == 0 {
		return nil
	}
	if warehouseID == "" {
		warehouseID = models.DefaultWarehouseID
	}

	now := time.Now().UTC()
	var newest struct {
		CachedAt time.Time `bson:"cached_at"`
	}
	err := r.col().FindOne(ctx, bson.M{
		"project_id":     projectID,
		"warehouse_id":   warehouseIDCond(warehouseID),
		"warehouse_hash": warehouseHash,
	}, options.FindOne().
		SetSort(bson.D{{Key: "cached_at", Value: -1}}).
		SetProjection(bson.M{"cached_at": 1})).Decode(&newest)
	switch {
	case errors.Is(err, mongo.ErrNoDocuments):
		newest.CachedAt = now
	case err != nil:
		return fmt.Errorf("schema cache upsert: read cached_at: %w", err)
	}

	writes := make([]mongo.WriteModel, 0, len(schemas))
	for key, sch := range schemas {
		sch.SampleData = CapSampleData(sch.SampleData)
		writes = append(writes, mongo.NewReplaceOneModel().
			SetFilter(bson.M{
				"project_id":     projectID,
				"warehouse_id":   warehouseIDCond(warehouseID),
				"warehouse_hash": warehouseHash,
				"schema_key":     key,
				"entry_kind":     notCatalogCond(),
			}).
			SetReplacement(SchemaCacheEntry{
				ProjectID:     projectID,
				WarehouseID:   warehouseID,
				WarehouseHash: warehouseHash,
				SchemaKey:     key,
				Schema:        sch,
				CachedAt:      newest.CachedAt,
				LastUsedAt:    now,
			}).
			SetUpsert(true))
	}
	if _, err := r.col().BulkWrite(ctx, writes, options.BulkWrite().SetOrdered(false)); err != nil {
		return fmt.Errorf("schema cache upsert: %w", err)
	}
	return nil
}

// DeleteTables removes the named tables' rows and nothing else.
func (r *SchemaCacheRepository) DeleteTables(ctx context.Context, projectID, warehouseID, warehouseHash string, keys []string) error {
	if projectID == "" {
		return errors.New("projectID is required")
	}
	if warehouseHash == "" {
		return errors.New("warehouseHash is required")
	}
	if len(keys) == 0 {
		return nil
	}
	if _, err := r.col().DeleteMany(ctx, bson.M{
		"project_id":     projectID,
		"warehouse_id":   warehouseIDCond(warehouseID),
		"warehouse_hash": warehouseHash,
		"entry_kind":     notCatalogCond(),
		"schema_key":     bson.M{"$in": keys},
	}); err != nil {
		return fmt.Errorf("schema cache delete tables: %w", err)
	}
	return nil
}

// schemaCacheSampleRowLimit caps how many sample rows the cache stores
// per table. The discovery on-demand lookup and blurb generation only
// need a few examples to pick out the value shape; more rows mean
// more risk of tripping the 16 MB BSON doc cap on wide DW tables.
const schemaCacheSampleRowLimit = 3

// schemaCacheSampleValueMaxRunes caps the rune count of any string-typed
// sample value before it goes into the cache. Wide MSSQL tables backed
// by VARCHAR(MAX) / XML / JSON commonly carry multi-MB values that
// destroy the 16 MB doc budget on their own. 256 runes is long enough
// to convey shape (URL prefix, format, key fragment) and short enough
// that a 3-row × 200-column table caps at well under 1 MB per cached
// doc. Counted in runes (not bytes) so multi-byte UTF-8 sequences
// are never split mid-codepoint — BSON strings must be valid UTF-8,
// and a byte-length truncation can leave a partial rune at the tail.
const schemaCacheSampleValueMaxRunes = 256

// schemaCacheSampleBinaryMaxBytes caps the byte count of any non-UTF-8
// []byte sample value before it goes into the cache. Binary values
// (VARBINARY, BLOB, FILESTREAM) are base64-encoded after truncation —
// 256 bytes encodes to ~344 chars, still tiny.
const schemaCacheSampleBinaryMaxBytes = 256

// CapSampleData returns a copy of rows with the row count capped at
// schemaCacheSampleRowLimit and each string / []byte value truncated
// per the rune / byte limits below. Non-string values (numbers,
// bools, time.Time) pass through untouched. Empty input returns nil
// so the BSON `omitempty` tag drops the field from the stored doc
// entirely.
func CapSampleData(rows []map[string]interface{}) []map[string]interface{} {
	if len(rows) == 0 {
		return nil
	}
	if len(rows) > schemaCacheSampleRowLimit {
		rows = rows[:schemaCacheSampleRowLimit]
	}
	out := make([]map[string]interface{}, len(rows))
	for i, r := range rows {
		capped := make(map[string]interface{}, len(r))
		for k, v := range r {
			capped[k] = capSampleValue(v)
		}
		out[i] = capped
	}
	return out
}

// capSampleValue truncates a single sample-row value when it is a
// long string or byte slice. Strings (and UTF-8 []byte) are truncated
// at a rune boundary so the result is always valid UTF-8 — required
// because BSON rejects strings with invalid UTF-8. Non-UTF-8 byte
// slices are base64-encoded after truncation so they can be stored
// as a BSON string without losing fidelity.
//
// Truncation markers tell downstream consumers (blurb generator,
// discovery LLM) the value is incomplete so the truncated form is
// not treated as the real value to match against:
//
//   - text:     "…(truncated, original N chars)"
//   - binary:   "…(truncated binary, original N bytes, base64)"
func capSampleValue(v interface{}) interface{} {
	switch x := v.(type) {
	case string:
		return capSampleString(x)
	case []byte:
		// MSSQL / Postgres drivers usually return CHAR / VARCHAR /
		// TEXT data as Go strings; []byte typically means VARBINARY,
		// BLOB, or text columns the driver couldn't decode. Treat as
		// text iff the bytes are valid UTF-8, otherwise base64.
		if utf8.Valid(x) {
			return capSampleString(string(x))
		}
		return capSampleBinary(x)
	default:
		return v
	}
}

// capSampleString returns s truncated at a rune boundary so it never
// exceeds schemaCacheSampleValueMaxRunes runes. The original rune
// count is reported in the marker so downstream consumers know how
// much was dropped.
func capSampleString(s string) string {
	runeCount := utf8.RuneCountInString(s)
	if runeCount <= schemaCacheSampleValueMaxRunes {
		return s
	}
	// Walk by rune so the byte slice ends on a codepoint boundary.
	byteEnd := len(s)
	runesSeen := 0
	for i := range s {
		if runesSeen >= schemaCacheSampleValueMaxRunes {
			byteEnd = i
			break
		}
		runesSeen++
	}
	return s[:byteEnd] + fmt.Sprintf("…(truncated, original %d chars)", runeCount)
}

// capSampleBinary returns a base64 representation of b's prefix, with
// a marker noting the original byte length. Used when raw bytes are
// not valid UTF-8 (typical for VARBINARY / BLOB / FILESTREAM columns)
// since BSON strings must be valid UTF-8 and []byte stored as Binary
// would not survive the LLM-facing string serialization downstream.
func capSampleBinary(b []byte) string {
	origLen := len(b)
	prefix := b
	if origLen > schemaCacheSampleBinaryMaxBytes {
		prefix = b[:schemaCacheSampleBinaryMaxBytes]
	}
	encoded := base64.StdEncoding.EncodeToString(prefix)
	if origLen <= schemaCacheSampleBinaryMaxBytes {
		return encoded
	}
	return encoded + fmt.Sprintf("…(truncated binary, original %d bytes, base64)", origLen)
}

// Touch records that a datasource's cached schema was needed now, which is
// what slides the idle retention off this datasource. The clock the retention
// runs on is the last USE, so without this call a project that ran discovery
// every single day would still have lost its cache a retention period after
// the last index.
//
// The filter deliberately omits entry_kind, so it covers every row of the
// datasource and a catalog row slides with the tables beside it. Leaving a
// kind out would be worse than not sliding at all: the reaper would take
// whatever was left behind, and a cache missing some of its rows still reads
// as a complete one to every consumer — they cannot tell a datasource with
// four tables from one that had five.
//
// That is a statement about the filter, not a promise of atomicity. One
// UpdateMany is atomic per document, so a write interrupted partway — a
// primary stepping down, and note that the driver does not retry a
// multi-document write — can leave some of a datasource's rows dated and the
// rest not, which the reaper can then split. Nothing here can close that: a
// multi-document transaction needs a replica set, and a standalone mongod is
// a supported deployment. What closes it is the next index run, which checks
// the cached keys against the recorded structure and rebuilds.
//
// warehouseHash scopes it to the CURRENT configuration. Rows left by a
// previous one are not in use and are not kept alive; the next index run for
// that datasource replaces them outright.
func (r *SchemaCacheRepository) Touch(ctx context.Context, projectID, warehouseID, warehouseHash string) error {
	if projectID == "" {
		return errors.New("projectID is required")
	}
	if warehouseHash == "" {
		return errors.New("warehouseHash is required")
	}
	if warehouseID == "" {
		warehouseID = models.DefaultWarehouseID
	}
	if _, err := r.col().UpdateMany(ctx, bson.M{
		"project_id":     projectID,
		"warehouse_id":   warehouseIDCond(warehouseID),
		"warehouse_hash": warehouseHash,
	}, bson.M{"$set": bson.M{"last_used_at": time.Now().UTC()}}); err != nil {
		return fmt.Errorf("schema cache touch: %w", err)
	}
	return nil
}

// Invalidate drops every cache row for a project. Exposed for the API's
// "reindex from scratch" button and for tests.
func (r *SchemaCacheRepository) Invalidate(ctx context.Context, projectID string) error {
	if projectID == "" {
		return errors.New("projectID is required")
	}
	if _, err := r.col().DeleteMany(ctx, bson.M{"project_id": projectID}); err != nil {
		return fmt.Errorf("schema cache invalidate: %w", err)
	}
	return nil
}

// CatalogCacheEntry is the on-disk shape for a catalog source's item refs.
//
// One doc per (project, warehouse, hash) rather than one per item: a catalog
// is a few hundred short strings, nowhere near the BSON cap that made the
// table cache one-doc-per-table, and reading it back as a single document
// keeps the "is this datasource indexed?" question a single lookup.
//
// It lives in the same collection as the table entries, distinguished by
// EntryKind, so it inherits the same idle retention and the same
// invalidation-by-hash behaviour without a second collection to provision.
// Touch deliberately does not filter on EntryKind, so this row slides with
// the tables of the datasource it belongs to.
type CatalogCacheEntry struct {
	ProjectID     string    `bson:"project_id"`
	WarehouseID   string    `bson:"warehouse_id"`
	WarehouseHash string    `bson:"warehouse_hash"`
	EntryKind     string    `bson:"entry_kind"`
	Refs          []string  `bson:"refs"`
	CachedAt      time.Time `bson:"cached_at"`
	// LastUsedAt carries the same meaning as on a table row: when a run last
	// needed it, which is what the idle retention expires on.
	LastUsedAt time.Time `bson:"last_used_at"`

	// DimensionRefs are the subset of Refs that identify or group rows, as
	// opposed to measuring them.
	//
	// Kept separately because Refs alone cannot answer "could this field
	// identify a record?" — a catalog names dimensions and metrics in one flat
	// list, and a source may spell them alike: a GA4 custom metric and a custom
	// event-scoped dimension are both customEvent:<name>. Anything deciding
	// whether a field can bind two datasources has to read this rather than
	// Refs, because a metric is a measure and joining on one is meaningless.
	//
	// Omitted when empty, and absent entirely on rows written before this
	// existed. A reader must treat absence as "not known", never as "no
	// dimensions" — the two are opposite answers and only a re-index tells
	// them apart.
	DimensionRefs []string `bson:"dimension_refs,omitempty"`
}

// notCatalogCond matches a table entry: one written without an entry_kind.
// Every doc predating catalog entries is in that set, so the condition costs
// existing caches nothing.
func notCatalogCond() bson.M {
	return bson.M{"$ne": catalogEntryKind}
}

// clearDatasourceCache removes everything cached for one datasource, of either
// kind, before a save writes the current state.
//
// Both kinds go, because a datasource has one or the other and never both: an
// index run either lists tables or reads a catalog, decided by whether the
// provider offers a catalog at all. So a save of either kind is the datasource
// saying what it now is, and leaving the other kind behind would leave the
// cache describing what it used to be.
//
// That is not hypothetical. A provider gaining a catalog — the source itself
// unchanged, so its config hash unchanged — would otherwise keep answering
// with the tables it no longer has, and every consumer would go on rendering
// and authorising them.
func (r *SchemaCacheRepository) clearDatasourceCache(ctx context.Context, projectID, warehouseID string) error {
	if _, err := r.col().DeleteMany(ctx, bson.M{
		"project_id":   projectID,
		"warehouse_id": warehouseIDCond(warehouseID),
	}); err != nil {
		return fmt.Errorf("schema cache clear prior: %w", err)
	}
	return nil
}

// catalogEntryKind marks a doc as a catalog ref list. Table entries carry no
// entry_kind, so they are matched by its absence and are unaffected.
const catalogEntryKind = "catalog"

// SaveCatalog records the refs a catalog source currently offers, and which of
// them identify or group rows rather than measuring them.
//
// The refs are what makes a catalog datasource usable downstream: they are
// the authority for "this datasource, at this config, offers exactly these
// items". Without them a consumer cannot tell a live catalog point from one
// left in the shared vector collection by a datasource that has since been
// removed — the index is not self-cleaning, and only a cache entry keyed by
// the current config hash can say what is current.
func (r *SchemaCacheRepository) SaveCatalog(ctx context.Context, projectID, warehouseID, warehouseHash string, refs, dimensionRefs []string) error {
	if projectID == "" {
		return errors.New("projectID is required")
	}
	if warehouseHash == "" {
		return errors.New("warehouseHash is required")
	}
	if warehouseID == "" {
		warehouseID = models.DefaultWarehouseID
	}

	// Clear everything this datasource had, and do it even when there is
	// nothing to write. An empty save means the datasource now offers nothing,
	// and returning early would leave the previous list standing as the
	// authority — so search would keep trusting points for items the source
	// has dropped. Replacing with nothing is a statement, not a no-op.
	if err := r.clearDatasourceCache(ctx, projectID, warehouseID); err != nil {
		return err
	}
	if len(refs) == 0 {
		return nil
	}

	now := time.Now().UTC()
	_, err := r.col().InsertOne(ctx, CatalogCacheEntry{
		ProjectID:     projectID,
		WarehouseID:   warehouseID,
		WarehouseHash: warehouseHash,
		EntryKind:     catalogEntryKind,
		Refs:          refs,
		DimensionRefs: dimensionRefs,
		CachedAt:      now,
		LastUsedAt:    now,
	})
	if err != nil {
		return fmt.Errorf("catalog cache save: %w", err)
	}
	return nil
}

// FindCatalog returns the refs a catalog source offered at this config hash,
// or nil when there is no entry — a cold cache, a config change that moved the
// hash, or a source that is not catalog-shaped. All three are the same answer
// to the caller: nothing is known, so treat the datasource as unindexed.
func (r *SchemaCacheRepository) FindCatalog(ctx context.Context, projectID, warehouseID, warehouseHash string) ([]string, error) {
	if projectID == "" || warehouseHash == "" {
		return nil, nil
	}
	if warehouseID == "" {
		warehouseID = models.DefaultWarehouseID
	}

	var entry CatalogCacheEntry
	err := r.col().FindOne(ctx, bson.M{
		"project_id":     projectID,
		"warehouse_id":   warehouseIDCond(warehouseID),
		"warehouse_hash": warehouseHash,
		"entry_kind":     catalogEntryKind,
	}).Decode(&entry)
	if errors.Is(err, mongo.ErrNoDocuments) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("catalog cache find: %w", err)
	}
	return entry.Refs, nil
}

// FindCatalogDimensions returns the subset of a catalog's items that identify
// or group rows, or nil when nothing is known.
//
// Nil is returned for a row written before dimension_refs existed as well as
// for no row at all, and both mean the same thing to a caller: this datasource
// is not indexed as far as this question is concerned. Falling back to Refs
// would be worse than answering nothing — it would hand back metrics as though
// they had been checked.
func (r *SchemaCacheRepository) FindCatalogDimensions(ctx context.Context, projectID, warehouseID, warehouseHash string) ([]string, error) {
	if projectID == "" || warehouseHash == "" {
		return nil, nil
	}
	if warehouseID == "" {
		warehouseID = models.DefaultWarehouseID
	}

	var entry CatalogCacheEntry
	err := r.col().FindOne(ctx, bson.M{
		"project_id":     projectID,
		"warehouse_id":   warehouseIDCond(warehouseID),
		"warehouse_hash": warehouseHash,
		"entry_kind":     catalogEntryKind,
	}).Decode(&entry)
	if errors.Is(err, mongo.ErrNoDocuments) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("catalog dimensions find: %w", err)
	}
	return entry.DimensionRefs, nil
}
