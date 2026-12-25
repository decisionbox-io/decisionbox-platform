package discovery

import (
	"reflect"
	"testing"
)

// keys builds a cached-key set.
func keys(ks ...string) map[string]struct{} {
	m := make(map[string]struct{}, len(ks))
	for _, k := range ks {
		m[k] = struct{}{}
	}
	return m
}

// A datasource whose structure, models, points and cache are all as recorded.
// Each test below takes this and breaks exactly one thing.
func healthy() DecisionInputs {
	fp := FingerprintTables([]TableStructure{
		tbl("s.orders", col("id", "INT64")),
		tbl("s.items", col("sku", "STRING")),
	}, FingerprintSourceBulk)
	return DecisionInputs{
		Stored: &Baseline{
			Fingerprint:           fp,
			BlurbModel:            "anthropic/claude-haiku-5-5",
			EmbeddingModel:        "openai/text-embedding-3-large",
			CredentialFingerprint: "cred-1",
		},
		Current:               fp,
		BlurbModel:            "anthropic/claude-haiku-5-5",
		EmbeddingModel:        "openai/text-embedding-3-large",
		CredentialFingerprint: "cred-1",
		PointCount:            2,
		CachedKeys:            keys("s.orders", "s.items"),
	}
}

func TestDecide_SkipsWhenNothingChanged(t *testing.T) {
	got := Decide(healthy())
	if !got.Skip || got.Reason != ReasonUnchanged {
		t.Fatalf("an unchanged datasource must skip: %+v", got)
	}
}

// Each of these must rebuild EVEN THOUGH the fingerprint matches. They are the
// four ways the index can be wrong while the structure is right.
func TestDecide_RebuildsDespiteAMatchingFingerprint(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*DecisionInputs)
		want   string
	}{
		{"a new description model", func(in *DecisionInputs) {
			in.BlurbModel = "anthropic/claude-opus-5"
		}, ReasonBlurbModelChanged},
		{"a new embedding model", func(in *DecisionInputs) {
			in.EmbeddingModel = "voyage/voyage-3"
		}, ReasonEmbeddingModelChanged},
		{"no points", func(in *DecisionInputs) {
			in.PointCount = 0
		}, ReasonNoPoints},
		{"a cache missing a row", func(in *DecisionInputs) {
			in.CachedKeys = keys("s.orders")
		}, ReasonCacheIncomplete},
		{"an empty cache", func(in *DecisionInputs) {
			in.CachedKeys = nil
		}, ReasonCacheEmpty},
		{"the operator forced it", func(in *DecisionInputs) {
			in.Forced = true
		}, ReasonForced},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			in := healthy()
			c.mutate(&in)
			got := Decide(in)
			if got.Skip {
				t.Fatalf("%s must rebuild, not skip", c.name)
			}
			if got.Reason != c.want {
				t.Fatalf("reason = %q, want %q", got.Reason, c.want)
			}
		})
	}
}

// force beats everything, including a healthy datasource — and it must not
// report a partial cache on the way past, because the forced path is about to
// delete the cache rather than find them missing.
func TestDecide_ForcedShortCircuits(t *testing.T) {
	in := healthy()
	in.Forced = true
	in.CachedKeys = keys("s.orders") // would otherwise be cache_incomplete
	got := Decide(in)
	if got.Reason != ReasonForced || got.Skip {
		t.Fatalf("forced must rebuild with reason forced: %+v", got)
	}
	if len(got.MissingKeys) != 0 {
		t.Fatal("a forced rebuild must not report missing cache keys; nothing went missing")
	}
}

// No baseline: neither skip, nor fail the cache check. The two need the same
// recorded structure, so a datasource indexed before any of this existed
// cannot fall into a rebuild loop over a comparison that was never possible.
func TestDecide_NoBaselineNeitherSkipsNorFailsTheCacheCheck(t *testing.T) {
	in := healthy()
	in.Stored = nil
	in.CachedKeys = nil // no cache either
	got := Decide(in)
	if got.Skip {
		t.Fatal("a datasource with no recorded structure must not skip")
	}
	if got.Reason != ReasonNoBaseline {
		t.Fatalf("reason = %q, want %q — not a cache complaint", got.Reason, ReasonNoBaseline)
	}
	if got.Delta.Any() {
		t.Fatal("there is nothing to compare against, so there is no delta to record")
	}
}

// A stored baseline that is itself empty is no baseline.
func TestDecide_EmptyBaselineIsNoBaseline(t *testing.T) {
	in := healthy()
	in.Stored = &Baseline{Fingerprint: FingerprintTables(nil, "x")}
	if got := Decide(in); got.Reason != ReasonNoBaseline || got.Skip {
		t.Fatalf("an empty recorded structure must read as no baseline: %+v", got)
	}
}

func TestDecide_StructureChangedCarriesTheDelta(t *testing.T) {
	in := healthy()
	in.Current = FingerprintTables([]TableStructure{
		tbl("s.orders", col("id", "INT64"), col("discount", "FLOAT64")),
		tbl("s.shipments", col("id", "INT64")),
	}, FingerprintSourceBulk)

	got := Decide(in)
	if got.Skip || got.Reason != ReasonStructureChanged {
		t.Fatalf("a changed structure must rebuild: %+v", got)
	}
	want := StructureDelta{
		Added:   []string{"s.shipments"},
		Removed: []string{"s.items"},
		Changed: []string{"s.orders"},
	}
	if !reflect.DeepEqual(got.Delta, want) {
		t.Fatalf("delta = %+v, want %+v", got.Delta, want)
	}
}

// A source that now reports NOTHING is treated as unreadable, not as a
// warehouse whose every table was dropped. Rebuilding is right either way —
// discovery then fails with the message an operator can act on — but recording
// "every table was removed" would put a false statement in front of the human
// who later reviews it.
func TestDecide_AnEmptyReadIsNotAMassDeletion(t *testing.T) {
	in := healthy()
	in.Current = FingerprintTables(nil, FingerprintSourceBulk)
	got := Decide(in)
	if got.Skip {
		t.Fatal("a source reporting no tables must not skip")
	}
	if got.Reason != ReasonNoStructure {
		t.Fatalf("reason = %q, want %q", got.Reason, ReasonNoStructure)
	}
	if got.Delta.Any() {
		t.Fatalf("an unreadable source must record no delta, got %+v", got.Delta)
	}
}

// The structure reason wins over a model change, because it is the more
// informative answer when both are true.
func TestDecide_StructureReasonWinsOverAModelChange(t *testing.T) {
	in := healthy()
	in.Current = FingerprintTables([]TableStructure{tbl("s.orders", col("id", "STRING"))}, "x")
	in.BlurbModel = "something/else"
	if got := Decide(in); got.Reason != ReasonStructureChanged {
		t.Fatalf("reason = %q, want %q", got.Reason, ReasonStructureChanged)
	}
}

// ---------------------------------------------------------------------------
// The partial-cache check
// ---------------------------------------------------------------------------

// A recorded structure covers every table the index was built from, with no
// allowance for ones the run could not reach — so a cache short of any of them
// is a cache that is not what the record describes.
//
// It was the other way round at first: the record listed the tables the run had
// missed and this check excused them. Review found the cost — one run later, a
// table missed because a read timed out is indistinguishable from one that is
// permanently unreadable, so the allowance made a TRANSIENT failure permanent
// and every later run reported "unchanged" while that table stayed
// unsearchable. Such a run now records no baseline at all, which is why there
// is nothing to excuse here.
func TestDecide_AnyMissingTableStopsTheSkip(t *testing.T) {
	fp := FingerprintTables([]TableStructure{
		tbl("s.orders", col("id", "INT64")),
		tbl("s.locked", col("id", "INT64")),
	}, FingerprintSourceBulk)
	in := DecisionInputs{
		Stored: &Baseline{
			Fingerprint: fp, BlurbModel: "m", EmbeddingModel: "e",
			CredentialFingerprint: "cred-1",
		},
		Current:               fp,
		BlurbModel:            "m",
		EmbeddingModel:        "e",
		CredentialFingerprint: "cred-1",
		PointCount:            1,
		CachedKeys:            keys("s.orders"),
	}
	got := Decide(in)
	if got.Skip || got.Reason != ReasonCacheIncomplete {
		t.Fatalf("a cache short of a recorded table must stop the skip: %+v", got)
	}
	if got.MissingCount != 1 || got.MissingKeys[0] != "s.locked" {
		t.Fatalf("missing = %v (%d)", got.MissingKeys, got.MissingCount)
	}
}

// The failure this check exists for: a cache that lost several of its rows.
func TestDecide_MissingKeysAreNamedAndCounted(t *testing.T) {
	var tables []TableStructure
	for _, k := range []string{"a", "b", "c", "d", "e", "f"} {
		tables = append(tables, tbl("s."+k, col("id", "INT64")))
	}
	fp := FingerprintTables(tables, FingerprintSourceBulk)
	in := DecisionInputs{
		Stored: &Baseline{
			Fingerprint: fp, BlurbModel: "m", EmbeddingModel: "e",
			CredentialFingerprint: "cred-1",
		},
		Current:               fp,
		BlurbModel:            "m",
		EmbeddingModel:        "e",
		CredentialFingerprint: "cred-1",
		PointCount:            6,
		CachedKeys:            keys("s.a", "s.b"),
	}
	got := Decide(in)
	if got.Skip || got.Reason != ReasonCacheIncomplete {
		t.Fatalf("a half cache must never be skipped: %+v", got)
	}
	if got.MissingCount != 4 {
		t.Fatalf("MissingCount = %d, want 4", got.MissingCount)
	}
	if !reflect.DeepEqual(got.MissingKeys, []string{"s.c", "s.d", "s.e", "s.f"}) {
		t.Fatalf("MissingKeys = %v, want the four missing keys, sorted", got.MissingKeys)
	}
}

// The named list is capped so a log line a human reads stays readable; the
// count is not.
func TestDecide_MissingKeysAreCapped(t *testing.T) {
	var tables []TableStructure
	for i := range 100 {
		tables = append(tables, tbl(string(rune('a'+i%26))+string(rune('a'+i/26))+".t", col("id", "INT64")))
	}
	fp := FingerprintTables(tables, FingerprintSourceBulk)
	in := DecisionInputs{
		Stored: &Baseline{
			Fingerprint: fp, BlurbModel: "m", EmbeddingModel: "e",
			CredentialFingerprint: "cred-1",
		},
		Current:               fp,
		BlurbModel:            "m",
		EmbeddingModel:        "e",
		CredentialFingerprint: "cred-1",
		PointCount:            100,
		CachedKeys:            keys("aa.t"),
	}
	got := Decide(in)
	if got.Reason != ReasonCacheIncomplete {
		t.Fatalf("reason = %q", got.Reason)
	}
	if len(got.MissingKeys) != maxReportedMissingKeys {
		t.Fatalf("named keys = %d, want the cap of %d", len(got.MissingKeys), maxReportedMissingKeys)
	}
	if got.MissingCount != 99 {
		t.Fatalf("MissingCount = %d, want the true total of 99", got.MissingCount)
	}
}

// A cache holding a row the recorded structure does not name is a divergence
// too. It should be unreachable — a save replaces a datasource's rows
// wholesale — but the condition is "the cache is not what the fingerprint
// describes", and answering it in one direction only would let the
// unreachable case through in silence.
func TestDecide_ExtraCachedRowsAreADivergence(t *testing.T) {
	in := healthy()
	in.CachedKeys = keys("s.orders", "s.items", "s.ghost")
	if got := Decide(in); got.Skip || got.Reason != ReasonCacheIncomplete {
		t.Fatalf("an extra cached row must stop the skip: %+v", got)
	}
}

// ---------------------------------------------------------------------------
// Catalog-shaped sources: one row, so presence is the only check
// ---------------------------------------------------------------------------

func TestDecide_CatalogShaped(t *testing.T) {
	fp := FingerprintTables([]TableStructure{tbl("activeUsers", col("kind", "metric"))}, FingerprintSourceCatalog)
	base := DecisionInputs{
		Stored: &Baseline{
			Fingerprint: fp, BlurbModel: "m", EmbeddingModel: "e",
			CredentialFingerprint: "cred-1",
		},
		Current:               fp,
		BlurbModel:            "m",
		EmbeddingModel:        "e",
		CredentialFingerprint: "cred-1",
		PointCount:            1,
		CatalogShaped:         true,
		CatalogRowPresent:     true,
		// Deliberately no CachedKeys: a catalog source has none, and the
		// table-shaped set comparison must not be applied to it.
	}
	if got := Decide(base); !got.Skip || got.Reason != ReasonUnchanged {
		t.Fatalf("an unchanged catalog source must skip even with no cached table keys: %+v", got)
	}

	gone := base
	gone.CatalogRowPresent = false
	if got := Decide(gone); got.Skip || got.Reason != ReasonCacheEmpty {
		t.Fatalf("a missing catalog row must rebuild: %+v", got)
	}
}

// A credential swap can leave every table and column visible while changing
// which ROWS the identity may read — and a cached table carries sample rows
// that reach the model. Reusing the index across one would go on serving rows
// collected under the previous identity.
//
// The datasource's configuration hash cannot catch it: the credential is
// resolved from the secret provider and is not part of the configuration.
func TestDecide_ACredentialSwapRebuilds(t *testing.T) {
	in := healthy()
	in.Stored.CredentialFingerprint = "abc123"
	in.CredentialFingerprint = "abc123"
	if got := Decide(in); !got.Skip {
		t.Fatalf("the same credential must still skip: %+v", got)
	}

	in.CredentialFingerprint = "def456"
	got := Decide(in)
	if got.Skip || got.Reason != ReasonCredentialChanged {
		t.Fatalf("a changed credential must rebuild: %+v", got)
	}
}

// An EMPTY fingerprint is a fact, not a gap, so a transition to or from it is a
// change.
//
// The structure and the fingerprint are written by the same save, so a record
// that has one has the other; an empty one means the credential was genuinely
// unreadable when the index was built — a datasource on ambient credentials,
// which is an ordinary BigQuery shape. Guarding the comparison on both sides
// being populated let exactly that datasource be given an explicit, more
// restricted service account and go on reusing sample rows collected under the
// ambient identity.
func TestDecide_AnIdentityThatCannotBeEstablishedIsNotAMatch(t *testing.T) {
	for _, tc := range []struct {
		name            string
		stored, current string
		wantSkip        bool
	}{
		// Two UNKNOWN identities are not the same identity: a datasource on
		// ambient credentials fingerprints as empty every time, so repointing
		// the agent's service account at one with narrower ROW access leaves
		// both sides empty and nothing else in the configuration moves.
		{"ambient all along", "", "", false},
		{"ambient, then an explicit credential", "", "def456", false},
		{"explicit, then unreadable", "abc123", "", false},
		{"the same explicit credential", "abc123", "abc123", true},
	} {
		in := healthy()
		in.Stored.CredentialFingerprint = tc.stored
		in.CredentialFingerprint = tc.current
		got := Decide(in)
		if got.Skip != tc.wantSkip {
			t.Errorf("%s (stored=%q current=%q): skip = %v, want %v (%s)",
				tc.name, tc.stored, tc.current, got.Skip, tc.wantSkip, got.Reason)
		}
	}
}

// "Not empty" is not "complete". The schema editor deletes a table's vector
// before its cache row, so a failure between the two leaves every expected
// cache key in place and that table unsearchable — and a non-zero check passes
// for as long as any other point survives.
func TestDecide_APartiallyMissingIndexIsNotReused(t *testing.T) {
	in := healthy()
	in.Stored.Points = 2
	in.PointCount = 2
	if got := Decide(in); !got.Skip {
		t.Fatalf("an index holding what it held must skip: %+v", got)
	}

	in.PointCount = 1
	if got := Decide(in); got.Skip || got.Reason != ReasonPointsIncomplete {
		t.Fatalf("an index short of a point must rebuild: %+v", got)
	}

	// A record written before the count existed carries 0, and is held to the
	// old bar of "not empty" rather than rebuilt for a comparison that was
	// never possible.
	in.Stored.Points = 0
	in.PointCount = 1
	if got := Decide(in); !got.Skip {
		t.Fatalf("a record with no recorded count must fall back to the weaker check: %+v", got)
	}
	in.PointCount = 0
	if got := Decide(in); got.Skip || got.Reason != ReasonNoPoints {
		t.Fatalf("an empty index must still rebuild: %+v", got)
	}
}

// The embedding identity is compared, not the model name — so a deployment
// swap that leaves the label alone still rebuilds. A reused run keeps the
// collection it has, so a deployment of a different width would otherwise make
// search fail at query time with nothing pointing at the cause.
func TestDecide_AnEmbeddingDeploymentSwapRebuilds(t *testing.T) {
	in := healthy()
	in.Stored.EmbeddingModel = "azure-openai/text-embedding-3-large#aaaaaaaaaaaa/3072"
	in.EmbeddingModel = "azure-openai/text-embedding-3-large#bbbbbbbbbbbb/3072"
	got := Decide(in)
	if got.Skip || got.Reason != ReasonEmbeddingModelChanged {
		t.Fatalf("a changed deployment must rebuild even on an unchanged model name: %+v", got)
	}
}

// An identity that cannot be ESTABLISHED is not a match, for either of the two
// that a reuse depends on.
//
// Both have the same shape: a label that cannot distinguish two different
// things. A datasource on ambient credentials fingerprints as empty every time,
// so repointing the agent's service account at one with narrower row access
// leaves both sides equal while the samples it may read change. An embedding
// deployment whose width is only known by probing — LiteLLM with dimensions left
// blank — can be repointed at a model of a different width with every label
// unchanged, and a reused index keeps the collection it has, so search then
// fails against the old width.
//
// Declining is not new strictness: before this mechanism every re-index
// rebuilt, so both changes were always picked up.
func TestDecide_AnUnestablishedIdentityDeclinesReuse(t *testing.T) {
	t.Run("an unknown credential", func(t *testing.T) {
		in := healthy()
		in.Stored.CredentialFingerprint = ""
		in.CredentialFingerprint = ""
		got := Decide(in)
		if got.Skip || got.Reason != ReasonCredentialUnknown {
			t.Fatalf("two unknown identities are not one identity: %+v", got)
		}
	})

	t.Run("an unknown embedding width", func(t *testing.T) {
		in := healthy()
		in.Stored.EmbeddingModel = ""
		in.EmbeddingModel = ""
		got := Decide(in)
		if got.Skip || got.Reason != ReasonEmbeddingModelUnknown {
			t.Fatalf("an embedding identity that cannot be established is not a match: %+v", got)
		}
	})

	t.Run("both established", func(t *testing.T) {
		if got := Decide(healthy()); !got.Skip {
			t.Fatalf("established identities must still skip: %+v", got)
		}
	})
}
