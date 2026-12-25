package database

import (
	"context"
	"fmt"

	gomongo "github.com/decisionbox-io/decisionbox/libs/go-common/mongodb"
	"github.com/decisionbox-io/decisionbox/services/api/models"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
)

// WarehouseCandidateRepository stores unsaved warehouse connections for the
// length of one agent run. See models.WarehouseCandidate.
type WarehouseCandidateRepository struct {
	col *mongo.Collection
}

func NewWarehouseCandidateRepository(db *DB) *WarehouseCandidateRepository {
	return &WarehouseCandidateRepository{col: db.Collection(gomongo.CollectionWarehouseCandidates)}
}

func (r *WarehouseCandidateRepository) Insert(ctx context.Context, c *models.WarehouseCandidate) error {
	if _, err := r.col.InsertOne(ctx, c); err != nil {
		return fmt.Errorf("insert warehouse candidate: %w", err)
	}
	return nil
}

func (r *WarehouseCandidateRepository) Delete(ctx context.Context, id string) error {
	if _, err := r.col.DeleteOne(ctx, bson.M{"_id": id}); err != nil {
		return fmt.Errorf("delete warehouse candidate: %w", err)
	}
	return nil
}
