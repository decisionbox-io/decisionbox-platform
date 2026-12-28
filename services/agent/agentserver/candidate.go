package agentserver

import (
	"context"
	"errors"
	"fmt"

	gomongodb "github.com/decisionbox-io/decisionbox/libs/go-common/mongodb"
	gosecrets "github.com/decisionbox-io/decisionbox/libs/go-common/secrets"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/database"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

// warehouseCandidate is an unsaved warehouse connection the api stored for
// this one run (--candidate): a connection test, or a schema listing, of a
// connection a person is still filling in. Mirrors the api's
// models.WarehouseCandidate; keep the two in sync.
type warehouseCandidate struct {
	ID          string                 `bson:"_id"`
	ProjectID   string                 `bson:"project_id"`
	WarehouseID string                 `bson:"warehouse_id"`
	Warehouse   models.WarehouseConfig `bson:"warehouse"`
	// Credential is what was typed. Empty means the saved one is kept.
	Credential string `bson:"credential"`
}

// candidateFinder is the one collection call loading a candidate makes.
type candidateFinder interface {
	FindOne(ctx context.Context, filter interface{}, opts ...*options.FindOneOptions) *mongo.SingleResult
}

// loadWarehouseCandidate reads a candidate by its id AND the project the run
// is for, so a run can never pick up a connection stored for another project.
func loadWarehouseCandidate(ctx context.Context, col candidateFinder, id, projectID string) (*warehouseCandidate, error) {
	var c warehouseCandidate
	err := col.FindOne(ctx, bson.M{"_id": id, "project_id": projectID}).Decode(&c)
	if errors.Is(err, mongo.ErrNoDocuments) {
		return nil, fmt.Errorf("the connection to test was not found for this project; it may have expired, try again")
	}
	if err != nil {
		return nil, fmt.Errorf("failed to load the connection to test: %w", err)
	}
	return &c, nil
}

// candidateRun is what a run needs to build its warehouse from a candidate:
// the project with the candidate in place, the id of the warehouse under test,
// and the secret provider that yields the candidate's credential.
type candidateRun struct {
	project     *models.Project
	warehouseID string
	secrets     gosecrets.Provider
}

// prepareWarehouse resolves the warehouse a --test-connection warehouse or
// --list-schemas run targets. Without a candidate that is the saved warehouse,
// exactly as before. With one, the candidate is loaded and put in its place.
func prepareWarehouse(ctx context.Context, db *database.DB, project *models.Project, warehouseID, candidateID string, secrets gosecrets.Provider, projectID string) (candidateRun, error) {
	if candidateID == "" {
		whID := warehouseID
		if whID == "" {
			whID = warehouseIDOrDefault(project.PrimaryWarehouse())
		}
		wh, ok := project.WarehouseByID(whID)
		if !ok || wh.Provider == "" {
			return candidateRun{}, fmt.Errorf("no warehouse %q configured", whID)
		}
		return candidateRun{project: project, warehouseID: whID, secrets: secrets}, nil
	}
	c, err := loadWarehouseCandidate(ctx, db.Collection(gomongodb.CollectionWarehouseCandidates), candidateID, projectID)
	if err != nil {
		return candidateRun{}, err
	}
	return applyWarehouseCandidate(project, warehouseID, c, secrets, projectID)
}

// applyWarehouseCandidate returns a copy of project in which the warehouse
// under test — warehouseID, or the primary when empty, resolved as for a saved
// warehouse — carries the candidate's provider, project, location, datasets and
// config. Its id, label and everything else it was saved with stay. A project
// with no warehouse yet gets the candidate as its primary.
//
// A non-empty candidate credential is returned for that warehouse's credential
// key alone; every other read goes to the secret provider, so an empty one
// falls back to the credential already saved.
func applyWarehouseCandidate(project *models.Project, warehouseID string, c *warehouseCandidate, secrets gosecrets.Provider, projectID string) (candidateRun, error) {
	if c.Warehouse.Provider == "" {
		return candidateRun{}, fmt.Errorf("the connection to test names no provider")
	}
	if warehouseID != "" && c.WarehouseID != "" && warehouseID != c.WarehouseID {
		return candidateRun{}, fmt.Errorf("the connection to test was stored for data source %q, not %q", c.WarehouseID, warehouseID)
	}

	whs := append([]models.WarehouseConfig(nil), project.EffectiveWarehouses()...)
	whID := warehouseID
	if whID == "" {
		whID = models.DefaultWarehouseID
		if len(whs) > 0 {
			whID = warehouseIDOrDefault(project.PrimaryWarehouse())
		}
	}

	idx := -1
	for i, w := range whs {
		if warehouseIDOrDefault(w) == whID {
			idx = i
			break
		}
	}
	if idx < 0 {
		if len(whs) > 0 {
			return candidateRun{}, fmt.Errorf("no warehouse %q configured", whID)
		}
		whs = []models.WarehouseConfig{{}}
		idx = 0
	}

	wh := whs[idx]
	wh.ID = whID
	wh.Provider = c.Warehouse.Provider
	wh.ProjectID = c.Warehouse.ProjectID
	wh.Location = c.Warehouse.Location
	wh.Datasets = c.Warehouse.Datasets
	wh.Config = c.Warehouse.Config
	whs[idx] = wh

	overlaid := *project
	overlaid.Warehouses = whs

	run := candidateRun{project: &overlaid, warehouseID: whID, secrets: secrets}
	if c.Credential != "" {
		if key, _, ok := warehouseCredentialKey(wh); ok {
			run.secrets = candidateSecrets{Provider: secrets, projectID: projectID, key: key, value: c.Credential}
		}
	}
	return run, nil
}

// candidateSecrets answers one secret — the warehouse under test's credential
// — with what was typed, and every other read from the real provider.
type candidateSecrets struct {
	gosecrets.Provider
	projectID, key, value string
}

func (s candidateSecrets) Get(ctx context.Context, projectID, key string) (string, error) {
	if projectID == s.projectID && key == s.key {
		return s.value, nil
	}
	return s.Provider.Get(ctx, projectID, key)
}
