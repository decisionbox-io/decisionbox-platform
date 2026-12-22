package database

import (
	"testing"
	"time"

	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
)

// Unit tests for the index-retirement decision and the schema cache's idle
// retention setting. Both are pure on purpose: the first decides whether a
// boot drops an index or fails, the second decides how long a cache lives,
// and neither answer is observable from the outside until a deployment is
// already in the state it got wrong.

func keyDoc(t *testing.T, d bson.D) bson.Raw {
	t.Helper()
	raw, err := bson.Marshal(d)
	if err != nil {
		t.Fatalf("marshal index key %v: %v", d, err)
	}
	return raw
}

func seconds(v int32) *int32 { return &v }

var (
	cachedAtKey  = bson.D{{Key: "cached_at", Value: 1}}
	lastUsedKey  = bson.D{{Key: "last_used_at", Value: 1}}
	projectIDKey = bson.D{{Key: "project_id", Value: 1}}
)

// A TTL on a key this release still wants is retired, so the ordinary index
// of the same name can be created. This is the upgrade case: every
// deployment that has already booted carries the 7-day reaper on cached_at.
func TestLegacyIndexDrops_RetiresTheExpiringIndexOnAWantedKey(t *testing.T) {
	specs := []*mongo.IndexSpecification{
		{Name: "_id_", KeysDocument: keyDoc(t, bson.D{{Key: "_id", Value: 1}})},
		{Name: "project_id_1_warehouse_hash_1", KeysDocument: keyDoc(t, bson.D{
			{Key: "project_id", Value: 1}, {Key: "warehouse_hash", Value: 1},
		})},
		{Name: "cached_at_1", KeysDocument: keyDoc(t, cachedAtKey), ExpireAfterSeconds: seconds(7 * 24 * 60 * 60)},
	}

	got := legacyIndexDrops(specs, nil, []bson.D{cachedAtKey})
	if len(got) != 1 || got[0] != "cached_at_1" {
		t.Fatalf("expected the expiring cached_at index to be dropped, got %v", got)
	}
}

// The second boot, and every boot after it. Once the index is plain it must
// be left alone: dropping it each time would take the key out from under
// /cache-info and the schema editor's cutoff on every restart.
func TestLegacyIndexDrops_LeavesThePlainIndexOnTheSameKey(t *testing.T) {
	specs := []*mongo.IndexSpecification{
		{Name: "cached_at_1", KeysDocument: keyDoc(t, cachedAtKey)},
	}

	if got := legacyIndexDrops(specs, nil, []bson.D{cachedAtKey}); len(got) != 0 {
		t.Fatalf("a plain index on an expiring-drop key must survive, got %v", got)
	}
}

// A TTL this release OWNS shares the collection with the retired one. Only
// the named keys are considered, or EnsureIndexes' own index would be dropped
// from under it on every boot.
func TestLegacyIndexDrops_IgnoresAnExpiringIndexOnAnotherKey(t *testing.T) {
	specs := []*mongo.IndexSpecification{
		{Name: schemaCacheIdleTTLIndexName, KeysDocument: keyDoc(t, lastUsedKey), ExpireAfterSeconds: seconds(720 * 60 * 60)},
		{Name: "cached_at_1", KeysDocument: keyDoc(t, cachedAtKey)},
	}

	if got := legacyIndexDrops(specs, nil, []bson.D{cachedAtKey}); len(got) != 0 {
		t.Fatalf("only the named keys may be retired, got %v", got)
	}
}

// The unconditional list still works the way it did, and the two lists are
// independent: a key in DropIndexKeys goes whether or not it expires.
func TestLegacyIndexDrops_UnconditionalKeysGoRegardlessOfExpiry(t *testing.T) {
	specs := []*mongo.IndexSpecification{
		{Name: "project_id_1", KeysDocument: keyDoc(t, projectIDKey)},
		{Name: "cached_at_1", KeysDocument: keyDoc(t, cachedAtKey)},
	}

	got := legacyIndexDrops(specs, []bson.D{projectIDKey}, []bson.D{cachedAtKey})
	if len(got) != 1 || got[0] != "project_id_1" {
		t.Fatalf("expected only the unconditional key to be dropped, got %v", got)
	}
}

// A key named in both lists is reported once — a double drop would fail the
// second DropOne with IndexNotFound and only look harmless because that code
// is tolerated.
func TestLegacyIndexDrops_NamesAnIndexOnce(t *testing.T) {
	specs := []*mongo.IndexSpecification{
		{Name: "cached_at_1", KeysDocument: keyDoc(t, cachedAtKey), ExpireAfterSeconds: seconds(60)},
	}

	got := legacyIndexDrops(specs, []bson.D{cachedAtKey}, []bson.D{cachedAtKey})
	if len(got) != 1 {
		t.Fatalf("an index named by both lists must be dropped once, got %v", got)
	}
}

// Nothing to do on a fresh deployment, and a nil entry in the listing is not
// a panic.
func TestLegacyIndexDrops_EmptyAndNilInputs(t *testing.T) {
	if got := legacyIndexDrops(nil, []bson.D{cachedAtKey}, []bson.D{cachedAtKey}); len(got) != 0 {
		t.Fatalf("no specs means nothing to drop, got %v", got)
	}
	specs := []*mongo.IndexSpecification{nil, {Name: "cached_at_1", KeysDocument: keyDoc(t, cachedAtKey), ExpireAfterSeconds: seconds(60)}}
	if got := legacyIndexDrops(specs, nil, []bson.D{cachedAtKey}); len(got) != 1 {
		t.Fatalf("a nil spec must be skipped, not fatal, got %v", got)
	}
}

// A differently-shaped key is not the key. indexKeyEquals compares fields,
// order and direction; this pins that the expiring branch goes through it
// rather than matching on the leading field.
func TestLegacyIndexDrops_ADifferentKeyShapeDoesNotMatch(t *testing.T) {
	specs := []*mongo.IndexSpecification{
		{Name: "cached_at_-1", KeysDocument: keyDoc(t, bson.D{{Key: "cached_at", Value: -1}}), ExpireAfterSeconds: seconds(60)},
		{Name: "project_id_1_cached_at_1", KeysDocument: keyDoc(t, bson.D{
			{Key: "project_id", Value: 1}, {Key: "cached_at", Value: 1},
		}), ExpireAfterSeconds: seconds(60)},
	}

	if got := legacyIndexDrops(specs, nil, []bson.D{cachedAtKey}); len(got) != 0 {
		t.Fatalf("a different key shape must not match, got %v", got)
	}
}

func TestSchemaCacheIdleRetention_DefaultsToThirtyDays(t *testing.T) {
	t.Setenv(schemaCacheIdleRetentionEnv, "")
	if got := schemaCacheIdleRetention(); got != 720*time.Hour {
		t.Fatalf("default retention = %s, want 720h", got)
	}
}

func TestSchemaCacheIdleRetention_HonoursAConfiguredDuration(t *testing.T) {
	t.Setenv(schemaCacheIdleRetentionEnv, "48h")
	if got := schemaCacheIdleRetention(); got != 48*time.Hour {
		t.Fatalf("retention = %s, want 48h", got)
	}
}

// Zero and negative both mean "expire everything immediately" to Mongo, which
// nobody writing them means. Unparseable falls back through GetEnvAsDuration.
func TestSchemaCacheIdleRetention_RefusesNonPositiveAndUnparseableValues(t *testing.T) {
	for _, v := range []string{"0", "0s", "-1h", "soon"} {
		t.Run(v, func(t *testing.T) {
			t.Setenv(schemaCacheIdleRetentionEnv, v)
			if got := schemaCacheIdleRetention(); got != 720*time.Hour {
				t.Fatalf("retention for %q = %s, want the 720h default", v, got)
			}
		})
	}
}
