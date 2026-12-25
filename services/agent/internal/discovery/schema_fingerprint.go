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

// How a structure fingerprint was read. Recorded for diagnosis and NEVER
// compared: a deployment that gains or loses the bulk capability — a
// middleware registered, a provider that grew one — must not read as a
// changed structure. That the three agree is the ColumnLister contract, and
// where they would not is the one failure this whole mechanism cannot survive.
const (
	// FingerprintSourceBulk is one ColumnLister round trip per dataset.
	FingerprintSourceBulk = "bulk"
	// FingerprintSourceFallback is the table-by-table walk.
	FingerprintSourceFallback = "fallback"
	// FingerprintSourceCatalog is a catalog-shaped source's item list.
	FingerprintSourceCatalog = "catalog"
)

// TableStructure is one table's structure: the key it is indexed under, and
// its columns. Only the name and the type of each column — see Fingerprint for
// what is deliberately left out.
type TableStructure struct {
	// Key is the qualified name the schema cache, the catalog line and the
	// vector points all use, so a fingerprint's keys compare directly against
	// the cache's schema_keys.
	Key string
	// Columns are the table's columns. Order is irrelevant: the hash sorts.
	Columns []ColumnStructure
}

// ColumnStructure is a column reduced to what a downstream artifact names.
type ColumnStructure struct {
	Name string
	Type string
}

// Fingerprint is a source's structure reduced to hashes.
//
// What it covers: the set of tables, and for each one its column names and
// types. What it deliberately does NOT cover, and why:
//
//   - Row counts and sample data. A warehouse that loads daily changes both
//     every day, and a fingerprint that moves every day detects nothing.
//   - Nullability. A column flipping between NULL and NOT NULL changes
//     nothing any downstream artifact names: not the description written for
//     the table, not the retrieval payload, not a query the model writes.
//   - Column order. The hash sorts, so a reordered ordinal_position — which a
//     table rebuild can produce with no change to the data — hashes equal.
//
// The hash format is an implementation detail rather than a wire format: it is
// only ever compared against a value this same code wrote. Changing it costs
// one full rebuild per datasource and then self-heals, so it is cheap to
// change and must not be treated as frozen — but it is not free, so don't.
type Fingerprint struct {
	// Overall is the single value a comparison reads.
	Overall string
	// Tables are the per-table hashes, sorted by key. The stored shape
	// (models.TableHash) is used directly so the repository and the hashing
	// never hold two copies of the same type that can drift apart.
	Tables []models.TableHash
	// Source says how this was read. Diagnostic only.
	Source string
}

// Empty reports whether the fingerprint describes nothing. A source with no
// tables is not a structure anybody can compare, and a run over one fails for
// its own reasons before any of this matters.
func (f Fingerprint) Empty() bool { return len(f.Tables) == 0 }

// Keys returns the table keys, sorted, which is the set the cache is checked
// against.
func (f Fingerprint) Keys() []string {
	keys := make([]string, 0, len(f.Tables))
	for _, t := range f.Tables {
		keys = append(keys, t.Key)
	}
	return keys
}

// hashOf returns the hex sha256 of s.
func hashOf(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// hashTable reduces one table to a hash of its key and its columns.
//
// The encoding is LENGTH-PREFIXED rather than delimiter-joined. A plain
// "name:type" join is ambiguous for any identifier containing the delimiter or
// a newline — which PostgreSQL permits in a quoted identifier — so two
// different column sets could hash alike, and a structural change would read
// as no change at all. Prefixing each part with its length removes the
// ambiguity for the same cost.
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
// Duplicate keys are folded to the LAST one seen rather than hashed twice: a
// provider that lists a table twice would otherwise produce a fingerprint that
// no cache can ever match, since the cache holds one row per key.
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

// fingerprintFromHashes folds per-table hashes into the overall hash.
//
// The overall hash is taken over the SORTED per-table hashes, each of which
// already carries its own key, so it is independent of the order tables were
// read in and still changes when any single table does.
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
// fingerprint. Such a source has no tables, so its structure IS its catalog.
//
// Each item contributes its ref, its kind and whether the credential can query
// it. The kind is in because a ref whose kind flipped changes what the index
// records and what may bind two datasources (see dimensionRefs); whether it is
// queryable is in because an item the credential can no longer read is dropped
// from the index, which is a change to what the index holds. The TEXT of
// Unavailable is out: it is a reason, not a structure, and its wording is the
// source's to vary.
//
// The descriptions themselves are out too, deliberately. They are what gets
// embedded, so a source that rewrites its own prose does change the index —
// but a catalog's prose is editorial and tends to churn, and a re-index is
// reachable from the override for exactly that. Structure here means the same
// thing it means for tables: what exists and what kind it is.
func FingerprintCatalog(items []gowarehouse.CatalogItem) Fingerprint {
	// EVERY variant of a ref, not just the last one seen.
	//
	// A catalog may list the same ref twice under different kinds — a GA4
	// custom dimension and a custom metric are both `customEvent:<name>` — and
	// the consumers do not read it as "the last one wins": indexableCatalogItems
	// keeps the FIRST usable item, and dimensionRefs looks at every kind a ref
	// carries, excluding a ref that is given more than one because neither
	// answer is safe to hand to something deciding whether a field identifies a
	// record.
	//
	// Keeping only the last would therefore miss a real change. Remove the
	// dimension from a ref that also has a metric listed after it and this hash
	// would not move, so the obsolete dimension stays indexed and stays eligible
	// to bind two datasources.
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
	prevByKey := make(map[string]string, len(prev.Tables))
	for _, t := range prev.Tables {
		prevByKey[t.Key] = t.Hash
	}
	curByKey := make(map[string]string, len(cur.Tables))
	for _, t := range cur.Tables {
		curByKey[t.Key] = t.Hash
	}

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

// Why an index run rebuilt, or did not. Stamped on the run and logged, so the
// answer to "why did pressing Re-index do nothing?" — or "why did it rebuild
// when nothing changed?" — is a word rather than an investigation.
const (
	// ReasonForced: the operator asked for a rebuild regardless.
	ReasonForced = "forced"
	// ReasonNoBaseline: nothing is recorded about this datasource's structure,
	// so there is nothing to compare and nothing may be assumed.
	ReasonNoBaseline = "no_baseline"
	// ReasonNoStructure: the source reports no tables at all. Treated as
	// unreadable rather than as "every table was dropped" — see Decide.
	ReasonNoStructure = "no_structure"
	// ReasonStructureChanged: tables or columns moved.
	ReasonStructureChanged = "structure_changed"
	// ReasonBlurbModelChanged: the descriptions would be written by a
	// different model than the ones in the index.
	ReasonBlurbModelChanged = "blurb_model_changed"
	// ReasonEmbeddingModelChanged: the vectors would be produced by a
	// different model than the ones in the index.
	ReasonEmbeddingModelChanged = "embedding_model_changed"
	// ReasonEmbeddingModelUnknown: the embedding deployment's identity cannot be
	// established, so it cannot be shown to be the one that produced the
	// index's vectors.
	ReasonEmbeddingModelUnknown = "embedding_model_unknown"
	// ReasonCredentialUnknown: the datasource's identity cannot be established,
	// so it cannot be shown to be the one the index's sample rows were
	// collected under. Two unknowns are not a match.
	//
	//nolint:gosec // G101 matches the NAME; the value is a reason word stamped
	// on a run record, and no credential appears anywhere in this package.
	ReasonCredentialUnknown = "credential_unknown"
	// ReasonCredentialChanged: the datasource's credential is not the one the
	// index's sample rows were collected under.
	//
	//nolint:gosec // G101 matches the NAME; the value is a reason word stamped
	// on a run record, and no credential appears anywhere in this package.
	ReasonCredentialChanged = "credential_changed"
	// ReasonNoPoints: this datasource has nothing in the vector store, so
	// there is no index to keep.
	ReasonNoPoints = "no_points"
	// ReasonPointsIncomplete: the vector store holds some of this datasource's
	// index but not all of what it was built with.
	ReasonPointsIncomplete = "points_incomplete"
	// ReasonCacheEmpty: nothing is cached for this configuration. The
	// deliberate case — a cleared cache, a re-scope, an idle reap.
	ReasonCacheEmpty = "cache_empty"
	// ReasonCacheIncomplete: SOME of the cache is there and some is not, which
	// is the failure a row-level reaper can leave behind and which reads as a
	// complete cache to every other consumer.
	ReasonCacheIncomplete = "cache_incomplete"
	// ReasonUnchanged: nothing to rebuild.
	ReasonUnchanged = "unchanged"
)

// maxReportedMissingKeys bounds how many keys a cache-incomplete log line
// names. Enough to recognise the shape of what went missing — one dataset, one
// alphabetical run, a scatter — without printing a thousand table names into a
// log a human is reading. The count is always reported in full.
const maxReportedMissingKeys = 20

// Baseline is what was recorded about a datasource the last time its index was
// built: the structure it was built from, and the models that built it.
type Baseline struct {
	Fingerprint Fingerprint
	// BlurbModel and EmbeddingModel are what wrote the descriptions and the
	// vectors. An unchanged structure is not the same as nothing to do: a
	// re-index is also how a new model reaches the index. Identities, not
	// display names — see models.SchemaFingerprintEntry.
	BlurbModel     string
	EmbeddingModel string
	// CredentialFingerprint identifies the warehouse credential the index's
	// sample rows were collected under.
	CredentialFingerprint string
	// Points is how many vector points the index HELD when it was built, or 0
	// on a record written before that was recorded.
	//
	// Compared against the live count, because "more than none" is not
	// "complete": the schema editor deletes a table's vector before its cache
	// row, so a failure between the two leaves every expected cache key in place
	// and the table unsearchable — and a check for a non-zero count passes for
	// as long as any other point survives. One number is enough and is exact,
	// where counting by kind would need a filter on the payload that, if wrong,
	// would read as zero and rebuild forever.
	Points uint64
}

// DecisionInputs is everything the skip decision reads. Deliberately plain
// data: the decision is the part that must be exhaustively testable, and it
// should not need a warehouse, a Mongo or a vector store to exercise.
type DecisionInputs struct {
	// Forced is the operator's override.
	Forced bool
	// Stored is the recorded baseline, or nil when there is none.
	Stored *Baseline
	// Current is the structure as it is now.
	Current Fingerprint
	// BlurbModel and EmbeddingModel are what this run would use.
	BlurbModel     string
	EmbeddingModel string
	// CredentialFingerprint is the credential this run would sample under.
	CredentialFingerprint string
	// PointCount is how many vector points this datasource has now.
	PointCount uint64
	// CatalogShaped says the datasource has one catalog row rather than a row
	// per table, so the cache check is presence rather than a set comparison.
	CatalogShaped     bool
	CatalogRowPresent bool
	// CachedKeys is the schema_key set cached for this configuration.
	CachedKeys map[string]struct{}
}

// Decision is what an index run does, and why.
type Decision struct {
	// Skip says the index is already correct and nothing needs rebuilding.
	Skip bool
	// Reason is one of the Reason* constants.
	Reason string
	// Delta is what moved, when the structure moved and there was a baseline
	// to compare against.
	Delta StructureDelta
	// MissingKeys names what the cache is missing, capped; MissingCount is the
	// true total.
	MissingKeys  []string
	MissingCount int
}

// Decide answers whether an index run can keep what is already indexed.
//
// The skip fires only when EVERY condition holds, and the checks are ordered so
// the reason an operator reads is the most informative one that applies. The
// conditions are not independent nice-to-haves; each one is a way the index can
// be wrong while the structure is right:
//
//   - the structure matches, and
//   - the models that would write the index are the ones that wrote it, and
//   - the datasource actually has points, and
//   - the cache holds exactly what the recorded structure says it should.
//
// That last one is why this exists in this shape. MongoDB's TTL deletes
// documents one at a time, so a reap — or an interrupted touch that left some
// rows dated earlier than their siblings — can leave half a datasource behind,
// and a half cache reads as a complete one to every consumer. A fingerprint
// match over half a cache would finish `ready` having rebuilt nothing. The
// check is possible in exactly the place the skip is, because both need the
// same recorded structure.
func Decide(in DecisionInputs) Decision {
	if in.Forced {
		return Decision{Reason: ReasonForced}
	}
	if in.Stored == nil || in.Stored.Fingerprint.Empty() {
		return Decision{Reason: ReasonNoBaseline}
	}
	// A source that now reports nothing is far more likely to be unreachable,
	// or to have had its grants changed, than to have had every table dropped.
	// Rebuilding is right either way — and discovery then fails with its own
	// "no tables discovered — check datasets and warehouse permissions", which
	// is the message an operator can act on. Recording it as a structural
	// change is what must not happen: a delta saying every table was removed
	// is a false statement that a human would later be asked to review.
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
	// An embedding identity that cannot be established is not a match either,
	// for the same reason an unknown credential is not: a deployment whose
	// vector width is only known by probing can be repointed at a model of a
	// different width with every label unchanged, and a reused index keeps the
	// collection it has.
	if in.EmbeddingModel == "" {
		return Decision{Reason: ReasonEmbeddingModelUnknown}
	}
	// A credential swap can leave every table and column visible while changing
	// which ROWS the identity may read, and a cached table carries sample rows
	// that reach the model. Reusing the index across one would go on serving
	// rows collected under the previous identity.
	//
	// Compared whenever they DIFFER, including when one side is empty: an empty
	// fingerprint is a fact rather than a gap, since the structure and the
	// fingerprint are written by the same save. So a datasource moving from
	// ambient credentials to an explicit service account is a change.
	if in.Stored.CredentialFingerprint != in.CredentialFingerprint {
		return Decision{Reason: ReasonCredentialChanged}
	}
	// But two UNKNOWN identities are not the same identity, and must not be
	// treated as one.
	//
	// A datasource on ambient credentials — BigQuery on a workload identity,
	// which is an ordinary production shape — fingerprints as empty every time.
	// Repointing the agent's service account at one with the same visible
	// tables and narrower ROW access therefore leaves both sides empty, and
	// reuse would go on serving samples the previous principal collected and the
	// current one may not read. Nothing in the datasource's configuration moves
	// either, so no other check sees it.
	//
	// Declining is the safe answer and is not new strictness: before this
	// mechanism every re-index rebuilt, so such a change was always picked up.
	// Reuse for this class costs that, which is a worse trade than losing the
	// saving. The cost is real — such a datasource never reuses its index — and
	// closing it properly means resolving who the ambient principal actually is
	// (the cloud's own identity endpoint), which is a larger change than this.
	if in.CredentialFingerprint == "" {
		return Decision{Reason: ReasonCredentialUnknown}
	}
	// The index must hold what it held when it was built — not merely
	// something. A record written before the count existed carries 0, and is
	// held to the old bar of "not empty" rather than being rebuilt for a
	// comparison that was never possible; the next successful run records a
	// count and every run after that compares it.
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

// decideCache runs the partial-cache check, returning (decision, false) when
// the cache is not what the recorded structure describes.
//
// An EMPTY cache and a PARTIAL one are reported differently on purpose. Three
// ordinary things empty a datasource's cache — the Clear schema cache action, a
// table-scope change, and the idle retention reclaiming an unused project — and
// all three are followed by exactly the rebuild this returns. A partial cache
// is the one that should never happen, and conflating them would bury it under
// the three routine cases, in a log line whose whole purpose is to leave a
// trace of a reap that split a datasource.
func decideCache(in DecisionInputs) (Decision, bool) {
	if in.CatalogShaped {
		// One document holds the whole catalog, so it is either there or it is
		// not; there is no partial state to detect.
		if !in.CatalogRowPresent {
			return Decision{Reason: ReasonCacheEmpty}, false
		}
		return Decision{}, true
	}

	// What the cache should hold: every table the recorded structure names.
	//
	// There is no allowance for tables the last index could not describe or
	// could not reach, and that is deliberate — it was the other way round
	// until review found what the allowance cost. A table missing from the
	// index because a read timed out or a description failed looks identical,
	// one run later, to one that is permanently unreadable; recording an
	// allowance for it made a TRANSIENT failure permanent, because every later
	// run then reported "unchanged" while that table stayed unsearchable.
	//
	// So a run that did not cover the whole structure records no baseline at
	// all (see SchemaIndexer.recordStructure). Such a datasource never reuses
	// its index — which is what it did before any of this existed, and the
	// re-index is how its missing tables get another attempt.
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
	// Extra rows are a divergence too: the cache would be describing tables the
	// recorded structure does not name. It should not be reachable — a save
	// replaces a datasource's rows wholesale — but "the cache is not what the
	// fingerprint describes" is the condition, and answering it in one
	// direction only would let the unreachable case through silently.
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

// StructureRead is a source's structure as read: the tables with their
// columns, and how they were read.
//
// The columns are kept, not just their hashes, because a comparison that finds
// a difference has to be able to say WHAT differs — and the stored record holds
// hashes only, by design. They live no longer than the run.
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
