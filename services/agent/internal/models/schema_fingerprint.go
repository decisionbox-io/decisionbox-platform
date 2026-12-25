package models

import "time"

// TableHash pairs a table's key with the hash of its structure, so a
// comparison can say WHICH tables moved rather than only that something did.
//
// A list rather than a map keyed by schema_key: a BSON field name cannot carry
// a dot cleanly and every key here is `dataset.table`.
type TableHash struct {
	Key  string `bson:"key" json:"key"`
	Hash string `bson:"hash" json:"hash"`
}

// SchemaFingerprintEntry is the on-disk record of a datasource's structure as
// of its last successful index: one current document per (project_id,
// warehouse_id, warehouse_hash).
//
// It lives in its own collection, project_schema_fingerprints, and NOT as a row
// in project_schema_cache. That is load-bearing: the cache is deleted by
// several ordinary actions (an operator clearing it, a table-scope change, the
// idle retention reclaiming an unused project), and a fingerprint reaped
// alongside it would leave the next index unable to tell "the cache was
// reaped" from "the warehouse changed". Keeping it apart is what makes an empty
// cache a fact the next run can reason about rather than a blank it has to
// guess at.
//
// Written by the agent only after an index run that covered EVERY table the
// structure named, so a stored entry always describes an index that exists and
// is complete. A run that could not describe or could not index some of them
// records nothing and the previous entry is cleared — see
// SchemaIndexer.recordStructure for why no record beats an optimistic one.
type SchemaFingerprintEntry struct {
	ProjectID     string `bson:"project_id" json:"project_id"`
	WarehouseID   string `bson:"warehouse_id" json:"warehouse_id"`
	WarehouseHash string `bson:"warehouse_hash" json:"warehouse_hash"`

	// OverallHash is the single value a comparison reads.
	OverallHash string `bson:"overall_hash" json:"overall_hash"`
	// TableHashes is the per-table breakdown, sorted by key, which is what
	// says which tables moved and which is compared against the cache.
	TableHashes []TableHash `bson:"table_hashes" json:"table_hashes"`
	// Source says how the structure was read — bulk, fallback, discovery or
	// catalog. Diagnostic only and NEVER compared: a deployment that gains or
	// loses the bulk capability must not read as a changed structure.
	Source string `bson:"source" json:"source"`

	// BlurbModel and EmbeddingModel are what wrote the descriptions and the
	// vectors in the index this describes. An unchanged structure is not the
	// same as nothing to do: a re-index is also how a new model reaches the
	// index.
	// Both are IDENTITIES rather than display names, because a display name is
	// not unique: a user-deployed endpoint serves its own model (so the model
	// name can be empty), and a gateway alias can serve a different model under
	// the same label. They therefore carry the provider and the deployment
	// configuration that decides which model actually answers.
	BlurbModel     string `bson:"blurb_model,omitempty" json:"blurb_model,omitempty"`
	EmbeddingModel string `bson:"embedding_model,omitempty" json:"embedding_model,omitempty"`

	// CredentialFingerprint identifies the warehouse credential the samples in
	// this index were collected under — a hash, never the credential.
	//
	// It is here because the configuration hash cannot carry it: that hash keys
	// every cached schema in every deployment, so its inputs are fixed, and the
	// credential is resolved from the secret provider rather than being part of
	// the configuration at all. Yet swapping a credential for a more restricted
	// identity leaves the same tables and columns visible while changing which
	// ROWS that identity may read — and a cached table carries sample rows,
	// which reach the model. Reusing an index across that change would go on
	// serving rows collected under the previous identity.
	CredentialFingerprint string `bson:"credential_fingerprint,omitempty" json:"credential_fingerprint,omitempty"`

	// IndexedPoints is how many vector points this datasource's index held when
	// it was built. Compared against the live count, because "not empty" is not
	// "complete" — see discovery.Baseline.Points. Absent on a record written
	// before it was recorded.
	IndexedPoints uint64 `bson:"indexed_points,omitempty" json:"indexed_points,omitempty"`

	// ComputedAt is when this structure was read; ValidatedAt is when it was
	// last confirmed still current, which a skipped run refreshes without
	// rewriting the structure.
	ComputedAt  time.Time `bson:"computed_at" json:"computed_at"`
	ValidatedAt time.Time `bson:"validated_at" json:"validated_at"`
	// RunID is the index run that recorded it.
	RunID string `bson:"run_id,omitempty" json:"run_id,omitempty"`
}

// SchemaChangeRecord is an immutable record of one detected structural change,
// in project_schema_changes.
//
// Append-only: it is the evidence a later review reads, so nothing rewrites
// one. Written at index time when a comparison against a recorded structure
// finds it moved, and by the cadence check through the same writer.
type SchemaChangeRecord struct {
	ProjectID     string `bson:"project_id" json:"project_id"`
	WarehouseID   string `bson:"warehouse_id" json:"warehouse_id"`
	WarehouseHash string `bson:"warehouse_hash" json:"warehouse_hash"`

	// AddedTables, RemovedTables and RetypedTables are what moved. A retyped
	// table carries its own column-level detail.
	AddedTables   []string            `bson:"added_tables,omitempty" json:"added_tables,omitempty"`
	RemovedTables []string            `bson:"removed_tables,omitempty" json:"removed_tables,omitempty"`
	RetypedTables []TableColumnChange `bson:"retyped_tables,omitempty" json:"retyped_tables,omitempty"`

	// The counts dropped by the per-list cap, so a change too large to record
	// in full still reports its true size rather than looking like the cap.
	AddedDropped   int `bson:"added_dropped,omitempty" json:"added_dropped,omitempty"`
	RemovedDropped int `bson:"removed_dropped,omitempty" json:"removed_dropped,omitempty"`
	RetypedDropped int `bson:"retyped_dropped,omitempty" json:"retyped_dropped,omitempty"`

	// PreviousHash and CurrentHash are the two overall hashes compared, so a
	// record can be tied back to the fingerprints that produced it.
	PreviousHash string `bson:"previous_hash,omitempty" json:"previous_hash,omitempty"`
	CurrentHash  string `bson:"current_hash" json:"current_hash"`
	// PreviousComputedAt is when the structure this was compared against was
	// read — which is how long the change could have been waiting.
	PreviousComputedAt time.Time `bson:"previous_computed_at,omitempty" json:"previous_computed_at,omitempty"`
	// BaselineMissing says the comparison had no recorded structure to work
	// from. Nothing in an index run writes a record in that state — there is no
	// change to report, only a first observation — but the cadence check
	// re-baselines, and a record it writes says so here rather than implying a
	// change nobody can see.
	BaselineMissing bool `bson:"baseline_missing,omitempty" json:"baseline_missing,omitempty"`

	DetectedAt      time.Time `bson:"detected_at" json:"detected_at"`
	DetectedByRunID string    `bson:"detected_by_run_id,omitempty" json:"detected_by_run_id,omitempty"`
}

// TableColumnChange is one table's column-level delta.
//
// The columns come from the schema cache rather than from the stored
// fingerprint: the fingerprint holds hashes, so it can say which tables moved
// but not how, and keeping a second copy of every column list would reach
// megabytes on an ERP-scale warehouse against a 16 MB document cap. When the
// cache is gone the table is still named and these three lists are empty,
// which is honest rather than invented.
type TableColumnChange struct {
	Table string `bson:"table" json:"table"`
	// AddedColumns and RemovedColumns are column names; RetypedColumns says
	// what each type changed from and to.
	AddedColumns   []string        `bson:"added_columns,omitempty" json:"added_columns,omitempty"`
	RemovedColumns []string        `bson:"removed_columns,omitempty" json:"removed_columns,omitempty"`
	RetypedColumns []ColumnRetyped `bson:"retyped_columns,omitempty" json:"retyped_columns,omitempty"`
	// ColumnsUnknown says the previous columns could not be read, so the three
	// lists above are empty because nothing was known and not because nothing
	// changed.
	ColumnsUnknown bool `bson:"columns_unknown,omitempty" json:"columns_unknown,omitempty"`
}

// ColumnRetyped is one column whose type changed.
type ColumnRetyped struct {
	Name string `bson:"name" json:"name"`
	From string `bson:"from" json:"from"`
	To   string `bson:"to" json:"to"`
}
