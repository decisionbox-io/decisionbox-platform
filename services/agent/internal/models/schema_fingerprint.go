package models

import "time"

// TableHash pairs a table's key with the hash of its structure, so a
// comparison can say which tables moved rather than only that something did.
//
// A list rather than a map: a BSON field name cannot carry a dot cleanly, and
// every key here is `dataset.table`.
type TableHash struct {
	Key  string `bson:"key" json:"key"`
	Hash string `bson:"hash" json:"hash"`
}

// SchemaFingerprintEntry records a datasource's structure as of its last
// successful index: one document per (project_id, warehouse_id,
// warehouse_hash).
//
// In its own collection rather than in project_schema_cache, which is
// load-bearing: the cache is deleted by several ordinary actions, and a
// fingerprint reaped alongside it would leave the next index unable to tell a
// reaped cache from a changed warehouse.
//
// The fingerprint fields are written only after an index run that covered every
// table the structure named, so where they are set they describe an index that
// exists and is complete — see SchemaIndexer.recordStructure for why no record
// beats an optimistic one. A discovery run that repairs the cache removes them
// and leaves only LastCheck.
type SchemaFingerprintEntry struct {
	ProjectID     string `bson:"project_id" json:"project_id"`
	WarehouseID   string `bson:"warehouse_id" json:"warehouse_id"`
	WarehouseHash string `bson:"warehouse_hash" json:"warehouse_hash"`

	// OverallHash is the single value a comparison reads; TableHashes is the
	// per-table breakdown, sorted by key, that says which tables moved.
	OverallHash string      `bson:"overall_hash" json:"overall_hash"`
	TableHashes []TableHash `bson:"table_hashes" json:"table_hashes"`
	// Source is how the structure was read. Diagnostic only and never
	// compared: a deployment that gains or loses the bulk capability must not
	// read as a changed structure.
	Source string `bson:"source" json:"source"`

	// BlurbModel and EmbeddingModel are what wrote the descriptions and the
	// vectors, as deployment IDENTITIES rather than display names: a name is
	// not unique, since a user-deployed endpoint serves its own model and a
	// gateway alias can serve a different model under the same label.
	BlurbModel     string `bson:"blurb_model,omitempty" json:"blurb_model,omitempty"`
	EmbeddingModel string `bson:"embedding_model,omitempty" json:"embedding_model,omitempty"`

	// CredentialFingerprint is a hash of the credential the samples were read
	// under, never the credential. Not derivable from the configuration hash:
	// the credential lives in the secret provider, and a narrower one leaves
	// the structure identical while changing which rows the samples hold.
	CredentialFingerprint string `bson:"credential_fingerprint,omitempty" json:"credential_fingerprint,omitempty"`

	// IndexedPoints is how many vector points the index held when built,
	// compared against the live count because "not empty" is not "complete"
	// (see discovery.Baseline.Points). Absent on older records.
	IndexedPoints uint64 `bson:"indexed_points,omitempty" json:"indexed_points,omitempty"`

	// ComputedAt is when this structure was read; ValidatedAt is when it was
	// last confirmed still current, which a reused run refreshes without
	// rewriting the structure.
	ComputedAt  time.Time `bson:"computed_at" json:"computed_at"`
	ValidatedAt time.Time `bson:"validated_at" json:"validated_at"`
	RunID       string    `bson:"run_id,omitempty" json:"run_id,omitempty"`

	// LastCheck is what a discovery run last knew about the source, for a
	// datasource whose index nothing vouches for. It never certifies an index:
	// an entry holding only this has no fingerprint, so an index run rebuilds.
	LastCheck *SchemaCheck `bson:"last_check,omitempty" json:"last_check,omitempty"`
}

// SchemaCheck is a structure and when it was last seen to be current: what the
// next staleness check compares against.
type SchemaCheck struct {
	At          time.Time   `bson:"at" json:"at"`
	OverallHash string      `bson:"overall_hash" json:"overall_hash"`
	TableHashes []TableHash `bson:"table_hashes" json:"table_hashes"`
}

// SchemaChangeRecord is one detected structural change, in
// project_schema_changes. Append-only: it is the evidence a later review
// reads, so nothing rewrites one.
type SchemaChangeRecord struct {
	ProjectID     string `bson:"project_id" json:"project_id"`
	WarehouseID   string `bson:"warehouse_id" json:"warehouse_id"`
	WarehouseHash string `bson:"warehouse_hash" json:"warehouse_hash"`

	AddedTables   []string            `bson:"added_tables,omitempty" json:"added_tables,omitempty"`
	RemovedTables []string            `bson:"removed_tables,omitempty" json:"removed_tables,omitempty"`
	RetypedTables []TableColumnChange `bson:"retyped_tables,omitempty" json:"retyped_tables,omitempty"`

	// Counts dropped by the per-list cap, so a change too large to record in
	// full still reports its true size rather than looking like the cap.
	AddedDropped   int `bson:"added_dropped,omitempty" json:"added_dropped,omitempty"`
	RemovedDropped int `bson:"removed_dropped,omitempty" json:"removed_dropped,omitempty"`
	RetypedDropped int `bson:"retyped_dropped,omitempty" json:"retyped_dropped,omitempty"`

	PreviousHash string `bson:"previous_hash,omitempty" json:"previous_hash,omitempty"`
	CurrentHash  string `bson:"current_hash" json:"current_hash"`
	// PreviousComputedAt is when the structure this was compared against was
	// read, or last confirmed by a discovery run — which is how long the change
	// could have been waiting.
	PreviousComputedAt time.Time `bson:"previous_computed_at,omitempty" json:"previous_computed_at,omitempty"`

	DetectedAt      time.Time `bson:"detected_at" json:"detected_at"`
	DetectedByRunID string    `bson:"detected_by_run_id,omitempty" json:"detected_by_run_id,omitempty"`
}

// TableColumnChange is one table's column-level delta.
//
// The columns come from the schema cache, not from the stored fingerprint,
// which holds hashes only: a second copy of every column list would reach
// megabytes on an ERP-scale warehouse against a 16 MB document cap.
type TableColumnChange struct {
	Table          string          `bson:"table" json:"table"`
	AddedColumns   []string        `bson:"added_columns,omitempty" json:"added_columns,omitempty"`
	RemovedColumns []string        `bson:"removed_columns,omitempty" json:"removed_columns,omitempty"`
	RetypedColumns []ColumnRetyped `bson:"retyped_columns,omitempty" json:"retyped_columns,omitempty"`
	// ColumnsUnknown says the previous columns could not be read, so the lists
	// above are empty because nothing was known, not because nothing changed.
	ColumnsUnknown bool `bson:"columns_unknown,omitempty" json:"columns_unknown,omitempty"`
}

// ColumnRetyped is one column whose type changed.
type ColumnRetyped struct {
	Name string `bson:"name" json:"name"`
	From string `bson:"from" json:"from"`
	To   string `bson:"to" json:"to"`
}
