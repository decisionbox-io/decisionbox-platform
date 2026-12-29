package discovery

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
	"strings"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// How a structure fingerprint was read. Recorded for diagnosis and never
// compared: a deployment that gains or loses the bulk capability must not read
// as a changed structure. That the three agree is the ColumnLister contract.
const (
	FingerprintSourceBulk     = "bulk"     // one ColumnLister round trip per dataset
	FingerprintSourceFallback = "fallback" // the table-by-table walk
	FingerprintSourceCatalog  = "catalog"  // a catalog-shaped source's item list
)

// TableStructure is one table's structure.
type TableStructure struct {
	// Key is the qualified name the schema cache, the catalog line and the
	// vector points all use, so a fingerprint's keys compare directly against
	// the cache's schema_keys.
	Key string
	// Dataset and Name are what the source calls the table, for reading it
	// again: Key cannot be split back into them. Not part of the hash.
	Dataset string
	Name    string
	// Columns in any order: the hash sorts.
	Columns []ColumnStructure
}

// ColumnStructure is a column reduced to what a downstream artifact names.
type ColumnStructure struct {
	Name string
	Type string
}

// Fingerprint is the set of tables and each one's column names and types,
// reduced to hashes.
//
// Deliberately excluded: row counts and sample data (a warehouse that loads
// daily would move every day, and a fingerprint that moves every day detects
// nothing), nullability (no downstream artifact names it) and column order
// (the hash sorts, so a table rebuild that reorders columns hashes equal).
//
// The hash format is an implementation detail, never a wire format: it is only
// ever compared against a value this same code wrote. Changing it costs one
// rebuild per datasource and then self-heals.
type Fingerprint struct {
	Overall string
	// Tables are the per-table hashes, sorted by key, in the stored shape so
	// the repository and the hashing cannot drift apart.
	Tables []models.TableHash
	Source string
}

// Empty reports whether the fingerprint describes nothing, which is not a
// structure anybody can compare.
func (f Fingerprint) Empty() bool { return len(f.Tables) == 0 }

// Keys returns the table keys, sorted: the set the cache is checked against.
func (f Fingerprint) Keys() []string {
	keys := make([]string, 0, len(f.Tables))
	for _, t := range f.Tables {
		keys = append(keys, t.Key)
	}
	return keys
}

func hashesByKey(tables []models.TableHash) map[string]string {
	out := make(map[string]string, len(tables))
	for _, t := range tables {
		out[t.Key] = t.Hash
	}
	return out
}

func hashOf(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// hashTable reduces one table to a hash of its key and its columns.
//
// Length-prefixed rather than delimiter-joined: a plain "name:type" join is
// ambiguous for an identifier containing the delimiter or a newline, which
// PostgreSQL permits, so two different column sets could hash alike and a
// structural change would read as no change.
func hashTable(key string, columns []ColumnStructure) string {
	encoded := make([]string, 0, len(columns))
	for _, c := range columns {
		encoded = append(encoded, fmt.Sprintf("%d:%s=%d:%s", len(c.Name), c.Name, len(c.Type), c.Type))
	}
	sort.Strings(encoded)
	var b strings.Builder
	fmt.Fprintf(&b, "%d:%s\n", len(key), key)
	for _, e := range encoded {
		b.WriteString(e)
		b.WriteByte('\n')
	}
	return hashOf(b.String())
}

// FingerprintTables reduces a set of table structures to a fingerprint.
//
// Duplicate keys fold to the last seen: the cache holds one row per key, so
// hashing a repeated table twice would produce a fingerprint no cache can
// match.
func FingerprintTables(tables []TableStructure, source string) Fingerprint {
	byKey := make(map[string]string, len(tables))
	for _, t := range tables {
		if t.Key == "" {
			continue
		}
		byKey[t.Key] = hashTable(t.Key, t.Columns)
	}
	return fingerprintFromHashes(byKey, source)
}

// fingerprintFromHashes folds per-table hashes into the overall hash, over the
// sorted hashes so the result does not depend on the order tables were read
// in. Each hash already carries its own key.
func fingerprintFromHashes(byKey map[string]string, source string) Fingerprint {
	tables := make([]models.TableHash, 0, len(byKey))
	for k, h := range byKey {
		tables = append(tables, models.TableHash{Key: k, Hash: h})
	}
	sort.Slice(tables, func(i, j int) bool { return tables[i].Key < tables[j].Key })

	hashes := make([]string, 0, len(tables))
	for _, t := range tables {
		hashes = append(hashes, t.Hash)
	}
	sort.Strings(hashes)

	return Fingerprint{
		Overall: hashOf(strings.Join(hashes, "\n")),
		Tables:  tables,
		Source:  source,
	}
}

// FingerprintCatalog reduces a catalog-shaped source's item list to a
// fingerprint: such a source has no tables, so its structure is its catalog.
//
// Each item contributes its ref, its kind (a flipped kind changes what may
// bind two datasources — see dimensionRefs) and whether it is queryable (an
// item the credential can no longer read is dropped from the index). The text
// of Unavailable is out: a reason, not a structure. The descriptions are out
// too — editorial prose churns, and the override is reachable for exactly
// that.
func FingerprintCatalog(items []gowarehouse.CatalogItem) Fingerprint {
	// Every variant of a ref, not just the last seen. A catalog may list one
	// ref twice under different kinds, and the consumers do not read that as
	// "last one wins" — indexableCatalogItems keeps the first usable item and
	// dimensionRefs looks at every kind. Keeping only the last would miss a
	// real change: remove the dimension from a ref that also has a metric
	// listed after it and this hash would not move.
	variants := make(map[string][]ColumnStructure, len(items))
	for _, it := range items {
		if it.Ref == "" {
			continue
		}
		variants[it.Ref] = append(variants[it.Ref], ColumnStructure{
			Name: it.Kind,
			Type: fmt.Sprintf("%t", it.Queryable()),
		})
	}
	byKey := make(map[string]string, len(variants))
	for ref, kinds := range variants {
		byKey[ref] = hashTable(ref, kinds)
	}
	return fingerprintFromHashes(byKey, FingerprintSourceCatalog)
}

// StructureDelta is what moved between two fingerprints, by table.
//
// Column-level detail is NOT here: a fingerprint holds hashes, so it can say
// which tables changed but not how. The previous columns live in the schema
// cache under the same configuration, which is where the caller reads them
// from — one bounded, projected query over just the changed keys, rather than
// a second copy of every column list in a document that would reach megabytes
// on an ERP-scale warehouse.
type StructureDelta struct {
	Added   []string
	Removed []string
	Changed []string
}

// Any reports whether anything moved.
func (d StructureDelta) Any() bool {
	return len(d.Added) > 0 || len(d.Removed) > 0 || len(d.Changed) > 0
}

// DiffFingerprints reports which tables were added, removed, or changed
// between two fingerprints. All three lists are sorted.
func DiffFingerprints(prev, cur Fingerprint) StructureDelta {
	prevByKey := hashesByKey(prev.Tables)
	curByKey := hashesByKey(cur.Tables)

	var d StructureDelta
	for key, hash := range curByKey {
		prevHash, existed := prevByKey[key]
		switch {
		case !existed:
			d.Added = append(d.Added, key)
		case prevHash != hash:
			d.Changed = append(d.Changed, key)
		}
	}
	for key := range prevByKey {
		if _, still := curByKey[key]; !still {
			d.Removed = append(d.Removed, key)
		}
	}
	sort.Strings(d.Added)
	sort.Strings(d.Removed)
	sort.Strings(d.Changed)
	return d
}

// Why an index run rebuilt, or did not. Stamped on the run and logged, so
// "why did pressing Re-index do nothing?" is a word rather than an
// investigation.
//
// The two //nolint:gosec below match the constant NAME; the values are reason
// words stamped on a run record, and no credential appears in this package.
const (
	ReasonForced     = "forced"      // the operator asked for a rebuild regardless
	ReasonNoBaseline = "no_baseline" // nothing recorded, so nothing may be assumed
	// ReasonNoStructure: the source reports no tables. Treated as unreadable
	// rather than as "every table was dropped" — see Decide.
	ReasonNoStructure           = "no_structure"
	ReasonStructureChanged      = "structure_changed"
	ReasonBlurbModelChanged     = "blurb_model_changed"
	ReasonEmbeddingModelChanged = "embedding_model_changed"
	// The two *Unknown reasons: an identity that cannot be ESTABLISHED cannot
	// be shown to be the one that built the index. Two unknowns are not a
	// match.
	ReasonEmbeddingModelUnknown = "embedding_model_unknown"
	ReasonCredentialUnknown     = "credential_unknown" //nolint:gosec
	ReasonCredentialChanged     = "credential_changed" //nolint:gosec
	ReasonNoPoints              = "no_points"          // nothing in the vector store
	ReasonPointsIncomplete      = "points_incomplete"  // some of the index, not all
	ReasonCacheEmpty            = "cache_empty"        // cleared, re-scoped or reaped
	// ReasonCacheIncomplete: some of the cache is there and some is not, which
	// is what a row-level reaper leaves behind and which reads as a complete
	// cache to every other consumer.
	ReasonCacheIncomplete = "cache_incomplete"
	ReasonUnchanged       = "unchanged"
)

// maxReportedMissingKeys bounds how many keys a cache-incomplete log line
// names: enough to recognise the shape of what went missing without printing a
// thousand table names. The count is always reported in full.
const maxReportedMissingKeys = 20

// Baseline is what was recorded about a datasource the last time its index was
// built: the structure it was built from, and the models that built it.
type Baseline struct {
	Fingerprint Fingerprint
	// BlurbModel and EmbeddingModel are identities, not display names — see
	// models.SchemaFingerprintEntry. An unchanged structure is not the same as
	// nothing to do: a re-index is also how a new model reaches the index.
	BlurbModel            string
	EmbeddingModel        string
	CredentialFingerprint string
	// Points is how many vector points the index held when built, or 0 on an
	// older record. Compared against the live count because "more than none"
	// is not "complete": the schema editor deletes a table's vector before its
	// cache row, so a failure between the two leaves every cache key in place
	// and the table unsearchable, while a non-zero check passes for as long as
	// any other point survives.
	Points uint64
}

// DecisionInputs is everything the skip decision reads. Plain data so the
// decision can be exercised exhaustively without a warehouse, a Mongo or a
// vector store.
type DecisionInputs struct {
	Forced bool
	// Stored is the recorded baseline, or nil when there is none.
	Stored  *Baseline
	Current Fingerprint
	// What this run would use, against the Baseline fields of the same names.
	BlurbModel            string
	EmbeddingModel        string
	CredentialFingerprint string
	PointCount            uint64
	// CatalogShaped says the datasource has one catalog row rather than a row
	// per table, so the cache check is presence rather than a set comparison.
	CatalogShaped     bool
	CatalogRowPresent bool
	CachedKeys        map[string]struct{}
}

// Decision is what an index run does, and why.
type Decision struct {
	// Skip says the index is already correct and nothing needs rebuilding.
	Skip   bool
	Reason string // one of the Reason* constants
	Delta  StructureDelta
	// MissingKeys names what the cache is missing, capped at
	// maxReportedMissingKeys; MissingCount is the true total.
	MissingKeys  []string
	MissingCount int
}

// Decide answers whether an index run can keep what is already indexed.
//
// Every condition must hold, and they are ordered so the reason an operator
// reads is the most informative one that applies. None is a nice-to-have: each
// is a way the index can be wrong while the structure is right — a model that
// has moved, a vector store that lost points, a cache that holds less than the
// index was built from.
func Decide(in DecisionInputs) Decision {
	if in.Forced {
		return Decision{Reason: ReasonForced}
	}
	if in.Stored == nil || in.Stored.Fingerprint.Empty() {
		return Decision{Reason: ReasonNoBaseline}
	}
	// A source reporting nothing is far likelier to be unreachable, or to have
	// had its grants changed, than to have had every table dropped. Rebuilding
	// is right either way; recording it as a structural change is what must
	// not happen, since a delta saying every table was removed is a false
	// statement a human would later be asked to review.
	if in.Current.Empty() {
		return Decision{Reason: ReasonNoStructure}
	}
	if in.Current.Overall != in.Stored.Fingerprint.Overall {
		return Decision{
			Reason: ReasonStructureChanged,
			Delta:  DiffFingerprints(in.Stored.Fingerprint, in.Current),
		}
	}
	if in.Stored.BlurbModel != in.BlurbModel {
		return Decision{Reason: ReasonBlurbModelChanged}
	}
	if in.Stored.EmbeddingModel != in.EmbeddingModel {
		return Decision{Reason: ReasonEmbeddingModelChanged}
	}
	// An identity that cannot be established is not a match: a deployment
	// whose vector width is only known by probing can be repointed at a model
	// of a different width with every label unchanged, and a reused index
	// keeps the collection it has.
	if in.EmbeddingModel == "" {
		return Decision{Reason: ReasonEmbeddingModelUnknown}
	}
	// A credential swap can leave every table and column visible while
	// changing which ROWS the identity may read, and a cached table carries
	// sample rows that reach the model. Compared whenever they differ,
	// including when one side is empty: both are written by the same save, so
	// moving from ambient credentials to a service account is a change.
	if in.Stored.CredentialFingerprint != in.CredentialFingerprint {
		return Decision{Reason: ReasonCredentialChanged}
	}
	// Two unknown identities are not the same identity. A datasource on
	// ambient credentials fingerprints as empty every time, so repointing the
	// agent at a principal with the same visible tables and narrower row
	// access leaves both sides empty and no other check sees it. The cost is
	// real — such a datasource never reuses its index — and closing it means
	// asking the cloud who the principal is, which is #685.
	if in.CredentialFingerprint == "" {
		return Decision{Reason: ReasonCredentialUnknown}
	}
	// The index must hold what it held when built, not merely something. A
	// record written before the count existed carries 0 and is held to the old
	// bar of "not empty" rather than rebuilt over a comparison that was never
	// possible.
	switch {
	case in.PointCount == 0:
		return Decision{Reason: ReasonNoPoints}
	case in.Stored.Points != 0 && in.PointCount != in.Stored.Points:
		return Decision{Reason: ReasonPointsIncomplete}
	}
	if d, ok := decideCache(in); !ok {
		return d
	}
	return Decision{Skip: true, Reason: ReasonUnchanged}
}

// decideCache returns (decision, false) when the cache is not what the
// recorded structure describes.
//
// Empty and partial are reported differently on purpose: three ordinary
// actions empty a cache and all three are followed by exactly this rebuild,
// while a partial cache should never happen. Conflating them would bury the
// one that matters under the routine cases.
func decideCache(in DecisionInputs) (Decision, bool) {
	if in.CatalogShaped {
		// One document holds the whole catalog, so it is either there or it is
		// not; there is no partial state to detect.
		if !in.CatalogRowPresent {
			return Decision{Reason: ReasonCacheEmpty}, false
		}
		return Decision{}, true
	}

	// Every table the recorded structure names, with no allowance for ones the
	// last index could not reach. An allowance was tried and made a TRANSIENT
	// failure permanent: one run later, a table missed because a read timed
	// out is indistinguishable from one that is permanently unreadable. A run
	// that did not cover the whole structure records no baseline instead (see
	// SchemaIndexer.recordStructure).
	expected := in.Stored.Fingerprint.Keys()

	if len(in.CachedKeys) == 0 {
		return Decision{Reason: ReasonCacheEmpty}, false
	}

	var missing []string
	for _, key := range expected {
		if _, ok := in.CachedKeys[key]; !ok {
			missing = append(missing, key)
		}
	}
	// Extra rows diverge too: the cache would describe tables the structure
	// does not name. Unreachable, since a save replaces a datasource's rows
	// wholesale — but the condition is "the cache is not what the fingerprint
	// describes", and answering it in one direction only would let the
	// unreachable case through silently.
	extra := len(in.CachedKeys) - (len(expected) - len(missing))

	if len(missing) > 0 || extra != 0 {
		sort.Strings(missing)
		capped := missing
		if len(capped) > maxReportedMissingKeys {
			capped = capped[:maxReportedMissingKeys]
		}
		return Decision{
			Reason:       ReasonCacheIncomplete,
			MissingKeys:  capped,
			MissingCount: len(missing),
		}, false
	}
	return Decision{}, true
}

// StructureRead is a source's structure as read. The columns are kept rather
// than just their hashes because a comparison that finds a difference has to
// say what differs, and the stored record holds hashes only. They live no
// longer than the run.
type StructureRead struct {
	Tables []TableStructure
	Source string
}

// Fingerprint reduces the read to the value that gets compared and stored.
func (s StructureRead) Fingerprint() Fingerprint {
	return FingerprintTables(s.Tables, s.Source)
}

// ColumnsByKey indexes the read by table key, for the column-level comparison.
func (s StructureRead) ColumnsByKey() map[string][]ColumnStructure {
	out := make(map[string][]ColumnStructure, len(s.Tables))
	for _, t := range s.Tables {
		out[t.Key] = t.Columns
	}
	return out
}

// Keys returns the keys the read covers.
func (s StructureRead) Keys() map[string]struct{} {
	out := make(map[string]struct{}, len(s.Tables))
	for _, t := range s.Tables {
		out[t.Key] = struct{}{}
	}
	return out
}
