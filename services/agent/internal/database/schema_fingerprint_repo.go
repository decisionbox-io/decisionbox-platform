package database

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

// SchemaFingerprintRepository persists what a datasource's structure was as of
// its last successful index, so the next run can tell whether anything has
// changed without paying for a rebuild to find out.
//
// One current document per (project_id, warehouse_id, warehouse_hash) — the
// config hash included, because a row keyed only by (project, warehouse) can
// answer from a configuration the datasource no longer has, confidently and
// with nothing to notice.
//
// A separate collection from project_schema_cache, deliberately: see
// models.SchemaFingerprintEntry.
//
// The agent is the only writer (it alone reads the warehouse); the indexes are
// created by the API on startup, as for every other collection the two share.
type SchemaFingerprintRepository struct {
	db *DB
}

func NewSchemaFingerprintRepository(db *DB) *SchemaFingerprintRepository {
	return &SchemaFingerprintRepository{db: db}
}

func (r *SchemaFingerprintRepository) col() *mongo.Collection {
	return r.db.Collection(CollectionSchemaFingerprints)
}

// Find returns the recorded structure for this datasource at this
// configuration, or (nil, nil) when there is none.
//
// Nil means "nothing is known", which every caller must treat as a reason to
// rebuild rather than as a reason to assume anything — and NOT as a reason to
// complain that the cache is incomplete, since the two questions need the same
// document and neither can be answered without it.
func (r *SchemaFingerprintRepository) Find(ctx context.Context, projectID, warehouseID, warehouseHash string) (*models.SchemaFingerprintEntry, error) {
	if projectID == "" {
		return nil, errors.New("projectID is required")
	}
	if warehouseHash == "" {
		return nil, errors.New("warehouseHash is required")
	}

	var entry models.SchemaFingerprintEntry
	err := r.col().FindOne(ctx, bson.M{
		"project_id":     projectID,
		"warehouse_id":   warehouseIDCond(warehouseID),
		"warehouse_hash": warehouseHash,
	}).Decode(&entry)
	if errors.Is(err, mongo.ErrNoDocuments) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("schema fingerprint find: %w", err)
	}
	return &entry, nil
}

// Save records the structure an index run just built from, replacing whatever
// was there for the same datasource and configuration.
//
// Called only after a successful index, so a stored entry always describes an
// index that exists. That invariant is what lets the next run read a stored
// fingerprint as "there is an index built from this structure" rather than as
// "something once intended to build one" — a run that died mid-rebuild leaves
// the previous entry standing, and the points check then catches the fact that
// the index it describes is gone.
//
// Rows for a configuration the datasource no longer has are left alone, as in
// the schema cache: they are invisible to every read and the next index for
// that configuration, should it ever return, replaces them.
func (r *SchemaFingerprintRepository) Save(ctx context.Context, entry *models.SchemaFingerprintEntry) error {
	if entry == nil {
		return errors.New("entry is required")
	}
	if entry.ProjectID == "" {
		return errors.New("projectID is required")
	}
	if entry.WarehouseHash == "" {
		return errors.New("warehouseHash is required")
	}
	if entry.WarehouseID == "" {
		entry.WarehouseID = models.DefaultWarehouseID
	}
	now := time.Now().UTC()
	if entry.ComputedAt.IsZero() {
		entry.ComputedAt = now
	}
	if entry.ValidatedAt.IsZero() {
		entry.ValidatedAt = entry.ComputedAt
	}

	filter := bson.M{
		"project_id":     entry.ProjectID,
		"warehouse_id":   warehouseIDCond(entry.WarehouseID),
		"warehouse_hash": entry.WarehouseHash,
	}
	if _, err := r.col().ReplaceOne(ctx, filter, entry, options.Replace().SetUpsert(true)); err != nil {
		return fmt.Errorf("schema fingerprint save: %w", err)
	}
	return nil
}

// Clear removes the recorded structure for this datasource and configuration.
//
// For a run that rebuilt the index but cannot say what from: a forced rebuild
// whose structural read failed, or one that left discovered tables out of the
// index. Leaving the previous record standing would be worse than having none,
// because it would describe an index that no longer exists — and a later run
// whose warehouse happened to match it would skip over the wrong index
// entirely. No record means the next run rebuilds once and records properly,
// which is the honest answer and self-correcting.
func (r *SchemaFingerprintRepository) Clear(ctx context.Context, projectID, warehouseID, warehouseHash string) error {
	if projectID == "" {
		return errors.New("projectID is required")
	}
	if warehouseHash == "" {
		return errors.New("warehouseHash is required")
	}
	if _, err := r.col().DeleteOne(ctx, bson.M{
		"project_id":     projectID,
		"warehouse_id":   warehouseIDCond(warehouseID),
		"warehouse_hash": warehouseHash,
	}); err != nil {
		return fmt.Errorf("schema fingerprint clear: %w", err)
	}
	return nil
}

// Validate records that the recorded structure was checked and still matches,
// without rewriting it.
//
// Separate from Save because the two mean different things and a reader has to
// be able to tell them apart: computed_at is when this structure was READ from
// the warehouse, validated_at is when it was last CONFIRMED current. A skipped
// run has read the structure and found it unchanged, so it refreshes the
// second and must not move the first — moving it would make a structure that
// has sat unchanged for a year look like it was just discovered.
func (r *SchemaFingerprintRepository) Validate(ctx context.Context, projectID, warehouseID, warehouseHash, runID string) error {
	if projectID == "" {
		return errors.New("projectID is required")
	}
	if warehouseHash == "" {
		return errors.New("warehouseHash is required")
	}
	set := bson.M{"validated_at": time.Now().UTC()}
	if runID != "" {
		set["run_id"] = runID
	}
	if _, err := r.col().UpdateOne(ctx, bson.M{
		"project_id":     projectID,
		"warehouse_id":   warehouseIDCond(warehouseID),
		"warehouse_hash": warehouseHash,
	}, bson.M{"$set": set}); err != nil {
		return fmt.Errorf("schema fingerprint validate: %w", err)
	}
	return nil
}
