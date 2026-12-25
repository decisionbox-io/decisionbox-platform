package agentserver

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/config"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/database"
)

// runListSchemas prints, as one JSON object on stdout, the schemas the
// warehouse's account can read: `--list-schemas` (optionally `--warehouse-id`,
// and `--candidate` for a connection that is not saved yet). It powers the
// schema picker of a connection being set up, so the warehouse needs no
// datasets chosen.
//
// Output: {"success":true,"supported":true,"schemas":[...]}, or supported
// false with an empty list for a provider that cannot list its schemas. On
// failure the caller prints {"success":false,"error":...} and exits non-zero,
// as --list-tables does.
func runListSchemas(cfg *config.Config, projectID, warehouseID, candidateID string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	ctx = gowarehouse.WithProjectID(ctx, projectID)

	mongoClient, err := initMongoDB(ctx, cfg)
	if err != nil {
		return err
	}
	defer func() { _ = mongoClient.Disconnect(ctx) }()

	db := database.New(mongoClient)
	project, err := database.NewProjectRepository(db).GetByID(ctx, projectID)
	if err != nil {
		return fmt.Errorf("failed to load project %s: %w", projectID, err)
	}

	secretProvider, err := initSecretProvider(mongoClient)
	if err != nil {
		return err
	}

	prepared, err := prepareWarehouse(ctx, db, project, warehouseID, candidateID, secretProvider, projectID)
	if err != nil {
		return err
	}
	whCtx := gowarehouse.WithWarehouseID(ctx, prepared.warehouseID)
	provider, err := buildWarehouseProvider(whCtx, prepared.project, prepared.warehouseID, prepared.secrets, projectID, false)
	if err != nil {
		return err
	}
	defer provider.Close()

	schemas, supported, err := gowarehouse.ListSchemas(whCtx, provider)
	if err != nil {
		return fmt.Errorf("failed to list schemas: %w", err)
	}
	out, err := json.Marshal(map[string]interface{}{
		"success":   true,
		"supported": supported,
		"schemas":   schemas,
	})
	if err != nil {
		return fmt.Errorf("failed to marshal result: %w", err)
	}
	fmt.Println(string(out))
	return nil
}
