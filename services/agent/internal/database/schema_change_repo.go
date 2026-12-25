package database

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"go.mongodb.org/mongo-driver/mongo"
)

// maxRecordedChangeEntries caps how many tables one change record names per
// list.
//
// A cap is needed because a configuration change can move thousands of tables
// at once and this document has a 16 MB limit, but the number matters less
// than what happens at it: the true count is kept alongside, so a record at the
// cap reports its real size instead of looking like the cap. 200 is enough that
// a human reviewing a change sees the shape of it — a dataset added, a prefix
// renamed, a scatter — and an eventual reviewer who needs all of them has the
// two fingerprints to compare.
const maxRecordedChangeEntries = 200

// SchemaChangeRepository appends the record of a detected structural change.
//
// Immutable by design: a record is the evidence a later review reads, so
// nothing here updates or replaces one. Append-only also means a change is
// never lost to a subsequent change — two columns added a week apart are two
// records, not one that overwrote the other.
//
// The agent writes at index time; the same writer serves the cadence check.
type SchemaChangeRepository struct {
	db *DB
}

func NewSchemaChangeRepository(db *DB) *SchemaChangeRepository {
	return &SchemaChangeRepository{db: db}
}

func (r *SchemaChangeRepository) col() *mongo.Collection {
	return r.db.Collection(CollectionSchemaChanges)
}

// Record appends one change record, capping its lists and keeping the dropped
// counts.
func (r *SchemaChangeRepository) Record(ctx context.Context, rec *models.SchemaChangeRecord) error {
	if rec == nil {
		return errors.New("record is required")
	}
	if rec.ProjectID == "" {
		return errors.New("projectID is required")
	}
	if rec.WarehouseID == "" {
		rec.WarehouseID = models.DefaultWarehouseID
	}
	if rec.DetectedAt.IsZero() {
		rec.DetectedAt = time.Now().UTC()
	}

	rec.AddedTables, rec.AddedDropped = capNames(rec.AddedTables)
	rec.RemovedTables, rec.RemovedDropped = capNames(rec.RemovedTables)
	if len(rec.RetypedTables) > maxRecordedChangeEntries {
		rec.RetypedDropped = len(rec.RetypedTables) - maxRecordedChangeEntries
		rec.RetypedTables = rec.RetypedTables[:maxRecordedChangeEntries]
	}

	if _, err := r.col().InsertOne(ctx, rec); err != nil {
		return fmt.Errorf("record schema change: %w", err)
	}
	return nil
}

// capNames truncates a name list and reports how many it dropped.
func capNames(names []string) ([]string, int) {
	if len(names) <= maxRecordedChangeEntries {
		return names, 0
	}
	return names[:maxRecordedChangeEntries], len(names) - maxRecordedChangeEntries
}
