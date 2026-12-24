package discovery

import (
	"context"

	"github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/database"
	applog "github.com/decisionbox-io/decisionbox/services/agent/internal/log"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// SchemaCache is the optional cache interface consumed by SchemaIndexer.
// The concrete implementation is database.SchemaCacheRepository; a nil
// cache disables the feature entirely (always-discover behaviour, which
// is what the existing tests exercise).
type SchemaCache interface {
	Find(ctx context.Context, projectID, warehouseID, warehouseHash string) (map[string]models.TableSchema, error)
	Save(ctx context.Context, projectID, warehouseID, warehouseHash string, schemas map[string]models.TableSchema) error
	// Touch slides the datasource's idle retention to now. Required rather
	// than optional, unlike CatalogCache below: an implementation that
	// quietly did not have it would leave the retention running from the last
	// index, which is the behaviour this interface exists to have fixed, and
	// nothing about a run would look wrong until the cache disappeared under
	// a project in daily use.
	Touch(ctx context.Context, projectID, warehouseID, warehouseHash string) error
	// CachedKeys is the set of table keys cached for this configuration.
	// Required rather than optional for the same reason as Touch: an
	// implementation that quietly did not have it would make the completeness
	// check impossible, and the skip would then fire over a cache nobody had
	// checked — which is the failure the check exists to prevent, reintroduced
	// silently.
	CachedKeys(ctx context.Context, projectID, warehouseID, warehouseHash string) (map[string]struct{}, error)
}

// SchemaColumnReader is optionally implemented by a SchemaCache that can also
// return a table's cached columns.
//
// Optional, because it serves only the column-level detail of a change record:
// without it a changed table is still named and its columns are reported as
// unknown, which is honest. Making it required would break every fake for a
// capability that is not load-bearing.
type SchemaColumnReader interface {
	ColumnsFor(ctx context.Context, projectID, warehouseID, warehouseHash string, keys []string) (map[string][]models.ColumnInfo, error)
}

// The real cache must satisfy it, asserted at compile time for the same reason
// CatalogCache is: every use is a type assertion, so a repository that stopped
// matching would not fail to build — it would silently stop being one, and
// every change record would report its columns as unknown while reporting
// success.
var _ SchemaColumnReader = (*database.SchemaCacheRepository)(nil)

// BeforeRebuild is an optional hook run once a datasource's index is going to
// be REBUILT, before anything destructive, and never on a run that keeps its
// index.
//
// It exists for the embedding pre-flight, which the run used to perform up
// front: a single ping embedding, so a credential, quota or dimension error
// surfaces immediately rather than twenty minutes into the pipeline. That is
// the right place for it while every run embeds — and the wrong one now, since
// a run that keeps its index embeds nothing. Up front it made a project with a
// perfectly good index unable even to CONFIRM that, and pay for the privilege,
// whenever the embedding service was down or out of quota.
//
// An error fails the run, as the pre-flight always did.
type BeforeRebuild func(ctx context.Context) error

// Fingerprinter reads a source's structure as cheaply as the source allows.
// The concrete SchemaFingerprinter satisfies it; the interface exists so the
// indexer's tests can supply a structure without a warehouse.
type Fingerprinter interface {
	ReadStructure(ctx context.Context) (StructureRead, error)
}

// FingerprintStore persists what a datasource's structure was as of its last
// successful index. Satisfied by database.SchemaFingerprintRepository.
//
// A nil store disables the whole mechanism and restores the behaviour that
// preceded it: every index run rebuilds. That is the right default for a
// caller that has not wired it, and it is what the existing unit tests
// exercise.
type FingerprintStore interface {
	Find(ctx context.Context, projectID, warehouseID, warehouseHash string) (*models.SchemaFingerprintEntry, error)
	Save(ctx context.Context, entry *models.SchemaFingerprintEntry) error
	Validate(ctx context.Context, projectID, warehouseID, warehouseHash, runID string) error
	// Clear removes the record, for a run that rebuilt but cannot say what
	// from. Required rather than optional: without it such a run leaves a
	// record describing an index that no longer exists, and a later run whose
	// warehouse happens to match it skips over the wrong index.
	Clear(ctx context.Context, projectID, warehouseID, warehouseHash string) error
}

// ChangeRecorder appends the record of a detected structural change.
// Satisfied by database.SchemaChangeRepository.
type ChangeRecorder interface {
	Record(ctx context.Context, rec *models.SchemaChangeRecord) error
}

var (
	_ FingerprintStore = (*database.SchemaFingerprintRepository)(nil)
	_ ChangeRecorder   = (*database.SchemaChangeRepository)(nil)
)

// CatalogCache is optionally implemented by a SchemaCache that can also
// persist the refs a catalog source offers.
//
// Separate from SchemaCache rather than added to it so every existing
// implementation — including the fakes in tests — keeps compiling and keeps
// working unchanged. A cache that does not implement this simply means a
// catalog source is not remembered between the index run and the processes
// that consume it.
type CatalogCache interface {
	FindCatalog(ctx context.Context, projectID, warehouseID, warehouseHash string) ([]string, error)
	SaveCatalog(ctx context.Context, projectID, warehouseID, warehouseHash string, refs, dimensionRefs []string) error
}

// The real cache must satisfy it. Asserted at compile time because every use of
// this interface is a type assertion: a repository that stops matching does not
// fail to build, it silently stops being a CatalogCache, and the index run then
// remembers nothing while reporting success. Changing SaveCatalog's signature
// did exactly that to two test fakes, which is how this line came to be here.
var _ CatalogCache = (*database.SchemaCacheRepository)(nil)

// CatalogRefsFor reads a datasource's catalog refs from the cache, returning
// nil when there are none to read.
//
// Shared by every caller that has to decide whether a datasource is usable,
// because they must all decide it the same way: a cache that does not support
// catalogs, a lookup that fails, and a source that genuinely has no catalog
// are one answer — "nothing is known" — and each caller then treats the
// datasource as having no catalog items rather than guessing it has some.
// Guessing the other way would let a failed lookup vouch for stale points.
//
// A lookup error is reported to the caller as well as returned empty, so it
// can say which datasource lost its catalog and why, rather than silently
// treating a transient failure as an empty source.
func CatalogRefsFor(ctx context.Context, cache SchemaCache, projectID, warehouseID, warehouseHash string) ([]string, error) {
	cc, ok := cache.(CatalogCache)
	if !ok {
		return nil, nil
	}
	refs, err := cc.FindCatalog(ctx, projectID, warehouseID, warehouseHash)
	if err != nil {
		return nil, err
	}
	return refs, nil
}

// TouchCache records that this datasource's cached schema was needed now, so
// its retention runs from this run rather than from the last index.
//
// Shared by every caller that begins work on a cached datasource, because
// they must all treat a failure the same way: the cache has already been read
// and is usable, so a bookkeeping write that failed is a warning and never a
// reason to refuse work the operator asked for. It is not swallowed either —
// a datasource whose touch keeps failing is one the reaper eventually takes,
// and the log line is the only warning anybody gets.
func TouchCache(ctx context.Context, cache SchemaCache, projectID, warehouseID, warehouseHash string) {
	if cache == nil {
		return
	}
	if err := cache.Touch(ctx, projectID, warehouseID, warehouseHash); err != nil {
		applog.WithError(err).WithFields(applog.Fields{
			"project_id":    projectID,
			"datasource_id": warehouseID,
		}).Warn("Schema cache retention not refreshed; the cache is still usable but will lapse if this keeps failing")
	}
}

// SearchAuthority builds the set of refs a datasource may legitimately return
// from a search: its cached tables plus its cached catalog items.
//
// Both halves are needed. Omitting the tables would drop every warehouse hit;
// omitting the catalog items drops every hit from a source that has no tables,
// which is the whole of what such a source can offer.
func SearchAuthority(schemas map[string]models.TableSchema, catalogRefs []string) map[string]bool {
	set := make(map[string]bool, len(schemas)+len(catalogRefs))
	for table := range schemas {
		set[table] = true
	}
	for _, ref := range catalogRefs {
		set[ref] = true
	}
	return set
}

// SearchAdmits reports whether a search hit is one the datasource whose
// authority set this is may return. hasTables says whether that datasource
// currently has tables indexed.
//
// A table or catalog item must be named in the set. A business definition is
// indexed with its datasource's tables and reads some of them (dependsOn): it
// is admitted while the datasource has tables and every table it reads is
// admitted, so it goes when they go — a removed datasource, or a table scoped
// out of the project.
func SearchAdmits(authority map[string]bool, hasTables bool, kind, ref string, dependsOn []string) bool {
	if warehouse.IsDefinitionKind(kind) {
		if !hasTables {
			return false
		}
		for _, table := range dependsOn {
			if !authority[table] {
				return false
			}
		}
		return true
	}
	return authority[ref]
}

// WarehouseConfigHash is warehouse.ConfigHash for this package's config type.
//
// The hash itself moved to the warehouse package because the collection it
// keys is read outside this module, and the hash is the only thing telling a
// row that describes the datasource as it IS from one describing it as it USED
// TO BE. A second implementation of it elsewhere would be a second chance to
// disagree about which rows are current.
func WarehouseConfigHash(cfg models.WarehouseConfig) string {
	return warehouse.ConfigHash(
		cfg.Provider, cfg.ProjectID, cfg.Location,
		cfg.Datasets, cfg.FilterField, cfg.FilterValue, cfg.Config,
	)
}
