package models

import "time"

// WarehouseCandidateTTL bounds how long an unsaved connection can outlive the
// run it was stored for, should the API stop before deleting it.
const WarehouseCandidateTTL = 10 * time.Minute

// WarehouseCandidate is an unsaved warehouse connection: the config and the
// credential a person is still filling in. The API stores one for the length
// of one agent run — a connection test or a schema listing — because the
// agent, not the API, connects to warehouses, and deletes it as soon as the
// run ends. The agent reads it by id and project (--candidate).
//
// Mirrored by the agent's warehouseCandidate; keep the two in sync.
type WarehouseCandidate struct {
	ID        string `bson:"_id" json:"-"`
	ProjectID string `bson:"project_id" json:"-"`
	// WarehouseID is the saved data source the candidate stands in for, empty
	// for the project's primary.
	WarehouseID string          `bson:"warehouse_id" json:"-"`
	Warehouse   WarehouseConfig `bson:"warehouse" json:"-"`
	// Credential is what was typed. Empty keeps the saved one. Never logged.
	Credential string    `bson:"credential" json:"-"`
	CreatedAt  time.Time `bson:"created_at" json:"-"`
	ExpiresAt  time.Time `bson:"expires_at" json:"-"`
}
