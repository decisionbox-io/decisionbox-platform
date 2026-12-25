package discovery

import (
	"reflect"
	"testing"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

func tbl(key string, cols ...[2]string) TableStructure {
	t := TableStructure{Key: key}
	for _, c := range cols {
		t.Columns = append(t.Columns, ColumnStructure{Name: c[0], Type: c[1]})
	}
	return t
}

func col(name, typ string) [2]string { return [2]string{name, typ} }

// ---------------------------------------------------------------------------
// What must hash EQUAL — the things that move without the structure moving
// ---------------------------------------------------------------------------

func TestFingerprint_IdenticalStructuresHashEqual(t *testing.T) {
	a := FingerprintTables([]TableStructure{
		tbl("sales.orders", col("id", "INT64"), col("total", "FLOAT64")),
		tbl("sales.customers", col("id", "INT64")),
	}, FingerprintSourceBulk)
	b := FingerprintTables([]TableStructure{
		tbl("sales.customers", col("id", "INT64")),
		tbl("sales.orders", col("total", "FLOAT64"), col("id", "INT64")),
	}, FingerprintSourceFallback)

	if a.Overall != b.Overall {
		t.Fatal("the same structure read in a different order, by a different source, must hash equal — otherwise every run reports drift")
	}
	if a.Source == b.Source {
		t.Fatal("test fixture is wrong: the two should have different sources")
	}
}

// A reordered column list is the same table. A table rebuilt with its columns
// in a new ordinal_position has not changed anything a description or a query
// names.
func TestFingerprint_ReorderedColumnsHashEqual(t *testing.T) {
	a := FingerprintTables([]TableStructure{tbl("s.t", col("a", "INT64"), col("b", "STRING"), col("c", "DATE"))}, "x")
	b := FingerprintTables([]TableStructure{tbl("s.t", col("c", "DATE"), col("a", "INT64"), col("b", "STRING"))}, "x")
	if a.Overall != b.Overall {
		t.Fatal("a reordered column list must hash equal")
	}
}

// The fingerprint covers the structure and nothing that moves with the DATA.
// A warehouse that loads daily changes its row counts and its sample rows every
// day, and a fingerprint that moves every day detects nothing. Nullability is
// out for a different reason: a NULL/NOT NULL flip changes nothing any
// description, retrieval payload or query names.
//
// Asserted through a StructureRead, which is what production compares, so the
// rules are pinned where they are actually applied: columnStructures is the
// function that drops everything but the name and the type.
func TestFingerprint_CoversStructureAndNothingThatMovesWithTheData(t *testing.T) {
	before := StructureRead{Source: "x", Tables: []TableStructure{
		tbl("s.t", col("id", "INT64"), col("total", "FLOAT64")),
	}}
	after := StructureRead{Source: "x", Tables: []TableStructure{
		tbl("s.t", col("id", "INT64"), col("total", "FLOAT64")),
	}}
	if before.Fingerprint().Overall != after.Fingerprint().Overall {
		t.Fatal("the same structure must hash equal")
	}

	// And the reduction itself drops the rest: a column carrying a row count,
	// a sample value or a nullability flag reaches the hash as name and type
	// alone.
	cols := columnStructures([]gowarehouse.ColumnSchema{
		{Name: "id", Type: "INT64", Nullable: false},
	})
	flipped := columnStructures([]gowarehouse.ColumnSchema{
		{Name: "id", Type: "INT64", Nullable: true},
	})
	if !reflect.DeepEqual(cols, flipped) {
		t.Fatalf("nullability must not survive the reduction: %+v vs %+v", cols, flipped)
	}
	if FingerprintTables([]TableStructure{{Key: "s.t", Columns: cols}}, "x").Overall !=
		FingerprintTables([]TableStructure{{Key: "s.t", Columns: flipped}}, "x").Overall {
		t.Fatal("a nullability flip must not change the fingerprint")
	}
}

// ---------------------------------------------------------------------------
// What must hash DIFFERENT, with the right delta
// ---------------------------------------------------------------------------

func TestFingerprint_ColumnChangesProduceTheRightDelta(t *testing.T) {
	prev := FingerprintTables([]TableStructure{
		tbl("s.keep", col("id", "INT64")),
		tbl("s.retype", col("id", "INT64"), col("amount", "INT64")),
		tbl("s.rename", col("id", "INT64"), col("old_name", "STRING")),
		tbl("s.drop_col", col("id", "INT64"), col("gone", "STRING")),
		tbl("s.removed", col("id", "INT64")),
	}, "x")
	cur := FingerprintTables([]TableStructure{
		tbl("s.keep", col("id", "INT64")),
		tbl("s.retype", col("id", "INT64"), col("amount", "FLOAT64")),
		tbl("s.rename", col("id", "INT64"), col("new_name", "STRING")),
		tbl("s.drop_col", col("id", "INT64")),
		tbl("s.added", col("id", "INT64")),
	}, "x")

	if prev.Overall == cur.Overall {
		t.Fatal("a changed structure must change the overall hash")
	}
	got := DiffFingerprints(prev, cur)
	want := StructureDelta{
		Added:   []string{"s.added"},
		Removed: []string{"s.removed"},
		Changed: []string{"s.drop_col", "s.rename", "s.retype"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("delta = %+v, want %+v", got, want)
	}
	if !got.Any() {
		t.Fatal("Any() must report true for a non-empty delta")
	}
}

func TestFingerprint_AddedColumnChangesOneTable(t *testing.T) {
	prev := FingerprintTables([]TableStructure{tbl("s.t", col("id", "INT64"))}, "x")
	cur := FingerprintTables([]TableStructure{tbl("s.t", col("id", "INT64"), col("extra", "STRING"))}, "x")
	got := DiffFingerprints(prev, cur)
	if !reflect.DeepEqual(got, StructureDelta{Changed: []string{"s.t"}}) {
		t.Fatalf("an added column must read as a changed table: %+v", got)
	}
}

func TestFingerprint_NoChangeIsAnEmptyDelta(t *testing.T) {
	f := FingerprintTables([]TableStructure{tbl("s.t", col("id", "INT64"))}, "x")
	if got := DiffFingerprints(f, f); got.Any() {
		t.Fatalf("identical fingerprints must produce an empty delta: %+v", got)
	}
}

// ---------------------------------------------------------------------------
// Encoding edge cases — where a delimiter-joined hash would be ambiguous
// ---------------------------------------------------------------------------

// Two different column sets must never hash alike. A plain "name:type" join is
// ambiguous for an identifier holding the delimiter or a newline, which
// PostgreSQL permits in a quoted identifier — and the consequence is a
// structural change that reads as no change at all.
func TestFingerprint_AmbiguousIdentifiersDoNotCollide(t *testing.T) {
	cases := [][2]TableStructure{
		{
			tbl("s.t", col("a:INT64=b", "STRING")),
			tbl("s.t", col("a", "INT64"), col("b", "STRING")),
		},
		{
			tbl("s.t", col("a\nb", "STRING")),
			tbl("s.t", col("a", "STRING"), col("b", "STRING")),
		},
		{
			tbl("s.t", col("ab", "STRING")),
			tbl("s.t", col("a", "STRING"), col("b", "STRING")),
		},
	}
	for i, c := range cases {
		a := FingerprintTables([]TableStructure{c[0]}, "x")
		b := FingerprintTables([]TableStructure{c[1]}, "x")
		if a.Overall == b.Overall {
			t.Errorf("case %d: two different column sets hashed alike — a real change would read as no change", i)
		}
	}
}

// The key is part of its own hash, so two tables with identical columns are
// still two different tables.
func TestFingerprint_KeyIsPartOfTheHash(t *testing.T) {
	a := FingerprintTables([]TableStructure{tbl("sales.orders", col("id", "INT64"))}, "x")
	b := FingerprintTables([]TableStructure{tbl("eu.orders", col("id", "INT64"))}, "x")
	if a.Overall == b.Overall {
		t.Fatal("the same columns under a different key must hash differently")
	}
}

// A provider that lists a table twice must not produce a fingerprint no cache
// can match: the cache holds one row per key.
func TestFingerprint_DuplicateKeysFold(t *testing.T) {
	once := FingerprintTables([]TableStructure{tbl("s.t", col("id", "INT64"))}, "x")
	twice := FingerprintTables([]TableStructure{
		tbl("s.t", col("id", "INT64")),
		tbl("s.t", col("id", "INT64")),
	}, "x")
	if once.Overall != twice.Overall {
		t.Fatal("a duplicated table must fold to one entry")
	}
	if len(twice.Tables) != 1 {
		t.Fatalf("expected one table entry, got %d", len(twice.Tables))
	}
}

func TestFingerprint_EmptyAndKeylessInputs(t *testing.T) {
	empty := FingerprintTables(nil, "x")
	if !empty.Empty() {
		t.Fatal("no tables must report Empty")
	}
	if empty.Overall == "" {
		t.Fatal("even an empty structure gets a hash, so a comparison never reads a missing value as a match")
	}
	// A table with no key cannot be cached or indexed under one, so it is
	// dropped rather than hashed under "".
	keyless := FingerprintTables([]TableStructure{tbl("", col("id", "INT64"))}, "x")
	if !keyless.Empty() {
		t.Fatal("a table with no key must be dropped")
	}
	// A table with no columns is a real table: an empty one still exists.
	noCols := FingerprintTables([]TableStructure{tbl("s.t")}, "x")
	if noCols.Empty() || len(noCols.Tables) != 1 {
		t.Fatal("a table with no columns must still be in the fingerprint")
	}
}

// ---------------------------------------------------------------------------
// Catalog-shaped sources
// ---------------------------------------------------------------------------

func TestFingerprintCatalog(t *testing.T) {
	base := []gowarehouse.CatalogItem{
		{Ref: "activeUsers", Kind: gowarehouse.ItemKindMetric, Text: "Active users"},
		{Ref: "country", Kind: gowarehouse.ItemKindDimension, Text: "Country"},
	}

	// Reordering is not a change.
	reordered := []gowarehouse.CatalogItem{base[1], base[0]}
	if FingerprintCatalog(base).Overall != FingerprintCatalog(reordered).Overall {
		t.Error("a reordered catalog must hash equal")
	}

	// Rewritten prose is not a structural change; the override exists for it.
	reworded := []gowarehouse.CatalogItem{
		{Ref: "activeUsers", Kind: gowarehouse.ItemKindMetric, Text: "People who used the app"},
		{Ref: "country", Kind: gowarehouse.ItemKindDimension, Text: "Country"},
	}
	if FingerprintCatalog(base).Overall != FingerprintCatalog(reworded).Overall {
		t.Error("a rewritten description must not read as a structural change")
	}

	// A ref added, removed, re-kinded or made unqueryable each trip.
	changes := map[string][]gowarehouse.CatalogItem{
		"added": append(append([]gowarehouse.CatalogItem{}, base...),
			gowarehouse.CatalogItem{Ref: "sessions", Kind: gowarehouse.ItemKindMetric, Text: "Sessions"}),
		"removed": {base[0]},
		"re-kinded": {
			{Ref: "activeUsers", Kind: gowarehouse.ItemKindDimension, Text: "Active users"},
			base[1],
		},
		"unqueryable": {
			{Ref: "activeUsers", Kind: gowarehouse.ItemKindMetric, Text: "Active users", Unavailable: "no access"},
			base[1],
		},
	}
	for name, items := range changes {
		if FingerprintCatalog(base).Overall == FingerprintCatalog(items).Overall {
			t.Errorf("a %s catalog item must change the fingerprint", name)
		}
	}

	// The reason text an item is unavailable FOR is the source's wording, not
	// a structure.
	otherReason := []gowarehouse.CatalogItem{
		{Ref: "activeUsers", Kind: gowarehouse.ItemKindMetric, Text: "Active users", Unavailable: "quota exceeded"},
		base[1],
	}
	if FingerprintCatalog(changes["unqueryable"]).Overall != FingerprintCatalog(otherReason).Overall {
		t.Error("the wording of an unavailability reason must not change the fingerprint")
	}

	// An item with no ref could never be written into a query.
	if !FingerprintCatalog([]gowarehouse.CatalogItem{{Kind: gowarehouse.ItemKindMetric, Text: "x"}}).Empty() {
		t.Error("an item with no ref must be dropped")
	}
}

// A catalog may list the same ref under two kinds — a GA4 custom dimension and
// a custom metric are both `customEvent:<name>` — and every consumer reads ALL
// of them: indexableCatalogItems keeps the first usable item, and dimensionRefs
// excludes a ref given more than one kind, because neither answer is safe to
// hand to something deciding whether a field identifies a record.
//
// Keeping only the last variant would therefore miss a real change: remove the
// dimension from a ref whose metric is listed after it and the hash would not
// move, leaving the obsolete dimension indexed and still eligible to bind two
// datasources.
func TestFingerprintCatalog_KeepsEveryVariantOfARef(t *testing.T) {
	both := []gowarehouse.CatalogItem{
		{Ref: "customEvent:signup", Kind: gowarehouse.ItemKindDimension, Text: "Signup"},
		{Ref: "customEvent:signup", Kind: gowarehouse.ItemKindMetric, Text: "Signups"},
	}
	// The dimension goes; the metric — listed last — stays.
	metricOnly := []gowarehouse.CatalogItem{both[1]}
	if FingerprintCatalog(both).Overall == FingerprintCatalog(metricOnly).Overall {
		t.Fatal("removing one kind of a doubly-listed ref must change the fingerprint; last-one-wins would miss it")
	}
	// And the other way round, for a ref whose dimension is listed last.
	dimensionOnly := []gowarehouse.CatalogItem{both[0]}
	if FingerprintCatalog(both).Overall == FingerprintCatalog(dimensionOnly).Overall {
		t.Fatal("removing the metric of a doubly-listed ref must change the fingerprint")
	}
	// Order among the variants is not a change.
	reversed := []gowarehouse.CatalogItem{both[1], both[0]}
	if FingerprintCatalog(both).Overall != FingerprintCatalog(reversed).Overall {
		t.Fatal("the order the variants are listed in is not a structural change")
	}
	// One of two variants becoming unqueryable is.
	oneUnavailable := []gowarehouse.CatalogItem{
		both[0],
		{Ref: "customEvent:signup", Kind: gowarehouse.ItemKindMetric, Text: "Signups", Unavailable: "no access"},
	}
	if FingerprintCatalog(both).Overall == FingerprintCatalog(oneUnavailable).Overall {
		t.Fatal("one variant of a ref becoming unqueryable must change the fingerprint")
	}
}
