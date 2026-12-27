//go:build integration

package database

import (
	"context"
	"testing"
	"time"

	gomongo "github.com/decisionbox-io/decisionbox/libs/go-common/mongodb"
	"github.com/decisionbox-io/decisionbox/services/api/models"
	"go.mongodb.org/mongo-driver/bson"
)

func TestInteg_WarehouseCandidate_InsertDeleteAndTTL(t *testing.T) {
	ctx := context.Background()
	repo := NewWarehouseCandidateRepository(testDB)
	col := testDB.Collection(gomongo.CollectionWarehouseCandidates)

	now := time.Now().UTC()
	c := &models.WarehouseCandidate{
		ID: "cand-integ-1", ProjectID: "proj-1", WarehouseID: "wh_2",
		Warehouse:  models.WarehouseConfig{Provider: "postgres", Datasets: []string{"public"}, Config: map[string]string{"host": "db.example.com"}},
		Credential: "typed-secret", CreatedAt: now, ExpiresAt: now.Add(models.WarehouseCandidateTTL),
	}
	if err := repo.Insert(ctx, c); err != nil {
		t.Fatal(err)
	}

	// The agent reads it by id and project, under these field names.
	var got bson.M
	if err := col.FindOne(ctx, bson.M{"_id": "cand-integ-1", "project_id": "proj-1"}).Decode(&got); err != nil {
		t.Fatalf("read back: %v", err)
	}
	wh, _ := got["warehouse"].(bson.M)
	if got["warehouse_id"] != "wh_2" || got["credential"] != "typed-secret" || wh["provider"] != "postgres" {
		t.Fatalf("stored = %v", got)
	}

	if err := repo.Delete(ctx, "cand-integ-1"); err != nil {
		t.Fatal(err)
	}
	if n, _ := col.CountDocuments(ctx, bson.M{"_id": "cand-integ-1"}); n != 0 {
		t.Fatalf("%d left after delete", n)
	}

	cursor, err := col.Indexes().List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var indexes []bson.M
	if err := cursor.All(ctx, &indexes); err != nil {
		t.Fatal(err)
	}
	for _, idx := range indexes {
		if keys, _ := idx["key"].(bson.M); keys["expires_at"] != nil {
			if ttl, ok := idx["expireAfterSeconds"].(int32); !ok || ttl != 0 {
				t.Fatalf("expires_at index expireAfterSeconds = %v, want 0", idx["expireAfterSeconds"])
			}
			return
		}
	}
	t.Fatal("no TTL index on expires_at")
}
