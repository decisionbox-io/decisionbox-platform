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
// its last successful index, or, once a discovery run has repaired its cache,
// as of that run's check.
//
// One document per (project_id, warehouse_id, warehouse_hash). The config hash
// is in the key because a row without it can answer from a configuration the
// datasource no longer has. A separate collection from project_schema_cache —
// see models.SchemaFingerprintEntry for why.
//
// The agent is the only writer; the API creates the indexes on startup, as for
// every other collection the two share.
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
// Nil means "nothing is known": a reason to rebuild, and not a reason to
// report the cache as incomplete, since both questions need this document.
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
// Called only after a successful index, so a stored entry always means "there
// is an index built from this structure" rather than "something once intended
// to build one".
//
// Rows for a configuration the datasource no longer has are left alone, as in
// the schema cache: they are invisible to every read.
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

// Clear removes the recorded structure for this datasource and configuration,
// for a run that rebuilt but cannot say what from.
//
// Leaving the previous record standing is worse than having none: it would
// describe an index that no longer exists, and a later run whose warehouse
// happened to match it would skip over the wrong index. No record means the
// next run rebuilds once and records properly.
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
// Separate from Save because computed_at is when the structure was READ and
// validated_at is when it was last CONFIRMED. Moving the first would make a
// structure that has sat unchanged for a year look newly discovered.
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

// Retire removes the fingerprint before a discovery run repairs the cache it
// describes, keeping what it was compared against as the last check. An index
// run then finds no fingerprint and rebuilds.
//
// expectedHash is the fingerprint the repair started from, "" for none. False
// means an index run has replaced the record since, so the repair must not
// write to the cache that run now vouches for.
func (r *SchemaFingerprintRepository) Retire(ctx context.Context, projectID, warehouseID, warehouseHash, expectedHash string, lastCheck models.SchemaCheck) (bool, error) {
	if expectedHash == "" {
		entry, err := r.Find(ctx, projectID, warehouseID, warehouseHash)
		if err != nil {
			return false, err
		}
		return entry == nil || entry.OverallHash == "", nil
	}
	if projectID == "" {
		return false, errors.New("projectID is required")
	}
	if warehouseHash == "" {
		return false, errors.New("warehouseHash is required")
	}
	if warehouseID == "" {
		warehouseID = models.DefaultWarehouseID
	}
	res, err := r.col().ReplaceOne(ctx, bson.M{
		"project_id":     projectID,
		"warehouse_id":   warehouseIDCond(warehouseID),
		"warehouse_hash": warehouseHash,
		"overall_hash":   expectedHash,
	}, bson.M{
		"project_id":     projectID,
		"warehouse_id":   warehouseID,
		"warehouse_hash": warehouseHash,
		"last_check":     lastCheck,
	})
	if err != nil {
		return false, fmt.Errorf("schema fingerprint retire: %w", err)
	}
	return res.MatchedCount > 0, nil
}

// SaveCheck records what a discovery run found, for a datasource without a
// fingerprint. Where there is one it writes nothing: an index run has certified
// a newer index, and its record wins.
func (r *SchemaFingerprintRepository) SaveCheck(ctx context.Context, projectID, warehouseID, warehouseHash string, check models.SchemaCheck) error {
	if projectID == "" {
		return errors.New("projectID is required")
	}
	if warehouseHash == "" {
		return errors.New("warehouseHash is required")
	}
	if warehouseID == "" {
		warehouseID = models.DefaultWarehouseID
	}
	_, err := r.col().UpdateOne(ctx, bson.M{
		"project_id":     projectID,
		"warehouse_id":   warehouseIDCond(warehouseID),
		"warehouse_hash": warehouseHash,
		"overall_hash":   bson.M{"$in": bson.A{"", nil}},
	}, bson.M{"$set": bson.M{
		"warehouse_id": warehouseID,
		"last_check":   check,
	}}, options.Update().SetUpsert(true))
	// The unique index refuses the insert when a fingerprint exists.
	if err != nil && !mongo.IsDuplicateKeyError(err) {
		return fmt.Errorf("schema check save: %w", err)
	}
	return nil
}
