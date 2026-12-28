package agentserver

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
	"testing"
	"time"

	goembedding "github.com/decisionbox-io/decisionbox/libs/go-common/embedding"
	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/discovery"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

func ids(whs []models.WarehouseConfig) []string {
	out := make([]string, len(whs))
	for i, w := range whs {
		out[i] = w.ID
	}
	return out
}

// warehousesToIndex drives which datasources index-schema builds a catalog for.
// It must list the primary first, then every other datasource once, so
// ask-serve's search_tables / lookup_schema work across all of them — while a
// legacy single-warehouse project still yields exactly one warehouse.
func TestWarehousesToIndex(t *testing.T) {
	t.Run("legacy single warehouse yields the synthesised default", func(t *testing.T) {
		p := &models.Project{Warehouse: models.WarehouseConfig{Provider: "postgres", Datasets: []string{"public"}}}
		got := ids(warehousesToIndex(p))
		if len(got) != 1 || got[0] != models.DefaultWarehouseID {
			t.Fatalf("got %v, want [%s]", got, models.DefaultWarehouseID)
		}
	})

	t.Run("multi-warehouse: primary first, others deduped in order", func(t *testing.T) {
		p := &models.Project{
			PrimaryWarehouseID: "wh_b",
			Warehouses: []models.WarehouseConfig{
				{ID: "wh_a", Provider: "snowflake"},
				{ID: "wh_b", Provider: "redshift"},
				{ID: "wh_c", Provider: "bigquery"},
			},
		}
		got := ids(warehousesToIndex(p))
		want := []string{"wh_b", "wh_a", "wh_c"}
		if len(got) != len(want) {
			t.Fatalf("got %v, want %v", got, want)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("got %v, want %v", got, want)
			}
		}
	})

	t.Run("id-less default entry is not double-indexed", func(t *testing.T) {
		// Primary resolves (via normalization) to the id-less entry; it must not
		// then reappear as a second, separate warehouse.
		p := &models.Project{
			PrimaryWarehouseID: models.DefaultWarehouseID,
			Warehouses: []models.WarehouseConfig{
				{ID: "wh_a", Provider: "snowflake"},
				{ID: "", Provider: "postgres"}, // the default
			},
		}
		got := warehousesToIndex(p)
		if len(got) != 2 {
			t.Fatalf("got %d warehouses, want 2 (no double-index): %v", len(got), ids(got))
		}
		if got[0].Provider != "postgres" {
			t.Fatalf("primary should be the id-less default (postgres), got %q", got[0].Provider)
		}
	})

	t.Run("no warehouse configured yields a single zero entry (fails downstream, as before)", func(t *testing.T) {
		got := warehousesToIndex(&models.Project{})
		if len(got) != 1 || got[0].Provider != "" {
			t.Fatalf("empty project should yield one zero warehouse, got %v", ids(got))
		}
	})
}

// fakeRunRecorder captures recorded runs for assertions (got = last, all = every).
type fakeRunRecorder struct {
	got *models.SchemaIndexRun
	all []*models.SchemaIndexRun
	err error
}

func (f *fakeRunRecorder) Record(_ context.Context, run *models.SchemaIndexRun) error {
	f.got = run
	f.all = append(f.all, run)
	return f.err
}

// stampSchemaIndexRun turns a per-datasource BuildIndex outcome into the durable
// run record. The mapping must be faithful on both the success and failure
// paths, and must never be derailed by a failing audit write.
func TestStampSchemaIndexRun(t *testing.T) {
	ctx := context.Background()
	start := time.Now().Add(-30 * time.Second)

	t.Run("success maps stats to a ready record", func(t *testing.T) {
		rec := &fakeRunRecorder{}
		wh := models.WarehouseConfig{ID: "wh_a", Label: "Redshift — Sales", Provider: "redshift"}
		stats := &discovery.Stats{
			Tables:         42,
			Blurbs:         40,
			BlurbTokensIn:  1000,
			BlurbTokensOut: 2000,
			PhaseDurations: map[string]time.Duration{
				models.SchemaIndexPhaseSchemaDiscovery:  3 * time.Second,
				models.SchemaIndexPhaseDescribingTables: 12 * time.Second,
			},
		}
		stampSchemaIndexRun(ctx, rec, "proj-1", "run-1", wh, "wh_a", start, stats, nil)

		got := rec.got
		if got == nil {
			t.Fatal("no run recorded")
		}
		if got.ProjectID != "proj-1" || got.DatasourceID != "wh_a" || got.RunID != "run-1" {
			t.Errorf("identity wrong: %+v", got)
		}
		if got.DatasourceName != "Redshift — Sales" {
			t.Errorf("datasource_name = %q, want label", got.DatasourceName)
		}
		if got.Status != models.SchemaIndexStatusReady || got.Error != "" {
			t.Errorf("status = %q err = %q, want ready/empty", got.Status, got.Error)
		}
		if got.Kind != models.SchemaIndexRunKindTables {
			t.Errorf("kind = %q", got.Kind)
		}
		if got.ObjectsIndexed != 42 || got.BlurbsGenerated != 40 {
			t.Errorf("counts: objects=%d blurbs=%d", got.ObjectsIndexed, got.BlurbsGenerated)
		}
		if got.TokensIn != 1000 || got.TokensOut != 2000 {
			t.Errorf("tokens: in=%d out=%d", got.TokensIn, got.TokensOut)
		}
		if got.PhaseDurations[models.SchemaIndexPhaseSchemaDiscovery] != 3000 ||
			got.PhaseDurations[models.SchemaIndexPhaseDescribingTables] != 12000 {
			t.Errorf("phase_durations (ms): %+v", got.PhaseDurations)
		}
		if got.StartedAt.IsZero() || got.FinishedAt.IsZero() || got.FinishedAt.Before(got.StartedAt) {
			t.Errorf("timestamps: start=%v finish=%v", got.StartedAt, got.FinishedAt)
		}
	})

	t.Run("failure with nil stats records failed + error, zero counts", func(t *testing.T) {
		rec := &fakeRunRecorder{}
		wh := models.WarehouseConfig{ID: "wh_b", Provider: "snowflake"} // no Label → provider fallback
		stampSchemaIndexRun(ctx, rec, "proj-1", "run-2", wh, "wh_b", start, nil, errors.New("connect: timeout"))

		got := rec.got
		if got == nil {
			t.Fatal("no run recorded")
		}
		if got.Status != models.SchemaIndexStatusFailed {
			t.Errorf("status = %q, want failed", got.Status)
		}
		if got.Error != "connect: timeout" {
			t.Errorf("error = %q", got.Error)
		}
		if got.DatasourceName != "snowflake" {
			t.Errorf("datasource_name = %q, want provider fallback", got.DatasourceName)
		}
		if got.ObjectsIndexed != 0 || got.BlurbsGenerated != 0 || got.TokensIn != 0 || got.TokensOut != 0 {
			t.Errorf("failed run should have zero counts, got %+v", got)
		}
		if len(got.PhaseDurations) != 0 {
			t.Errorf("failed run (nil stats) should have no phase durations, got %+v", got.PhaseDurations)
		}
	})

	t.Run("datasource_name falls back to id when label + provider empty", func(t *testing.T) {
		rec := &fakeRunRecorder{}
		stampSchemaIndexRun(ctx, rec, "proj-1", "run-3", models.WarehouseConfig{}, "default", start, &discovery.Stats{}, nil)
		if rec.got.DatasourceName != "default" {
			t.Errorf("datasource_name = %q, want id fallback", rec.got.DatasourceName)
		}
	})

	t.Run("a failing recorder does not panic", func(t *testing.T) {
		rec := &fakeRunRecorder{err: errors.New("mongo down")}
		// Must not panic / must swallow the write error (best-effort audit).
		stampSchemaIndexRun(ctx, rec, "proj-1", "run-4", models.WarehouseConfig{Provider: "postgres"}, "default", start, &discovery.Stats{Tables: 1, Blurbs: 1}, nil)
	})
}

// stampSetupFailure must record a failed run for EVERY configured datasource
// when a run dies during project-wide setup (before per-datasource indexing),
// so the durable history reflects the failure instead of a stale prior success.
func TestStampSetupFailure(t *testing.T) {
	ctx := context.Background()
	start := time.Now().Add(-5 * time.Second)
	setupErr := errors.New("embedding pre-flight failed")

	t.Run("multi-warehouse stamps a failed record per datasource", func(t *testing.T) {
		rec := &fakeRunRecorder{}
		project := &models.Project{
			PrimaryWarehouseID: "wh_b",
			Warehouses: []models.WarehouseConfig{
				{ID: "wh_a", Provider: "snowflake"},
				{ID: "wh_b", Provider: "redshift"},
			},
		}
		stampSetupFailure(ctx, rec, "proj-1", "run-1", project, start, setupErr)

		if len(rec.all) != 2 {
			t.Fatalf("recorded %d runs, want one per datasource (2)", len(rec.all))
		}
		seen := map[string]bool{}
		for _, r := range rec.all {
			seen[r.DatasourceID] = true
			if r.Status != models.SchemaIndexStatusFailed || r.Error != setupErr.Error() {
				t.Errorf("record for %s: status=%q err=%q, want failed + setup error", r.DatasourceID, r.Status, r.Error)
			}
			if r.ObjectsIndexed != 0 {
				t.Errorf("setup failure should have zero objects, got %d", r.ObjectsIndexed)
			}
		}
		if !seen["wh_a"] || !seen["wh_b"] {
			t.Errorf("expected both datasources stamped, saw %v", seen)
		}
	})

	t.Run("legacy single warehouse stamps one default record", func(t *testing.T) {
		rec := &fakeRunRecorder{}
		project := &models.Project{Warehouse: models.WarehouseConfig{Provider: "postgres", Datasets: []string{"public"}}}
		stampSetupFailure(ctx, rec, "proj-1", "run-1", project, start, setupErr)
		if len(rec.all) != 1 || rec.all[0].DatasourceID != models.DefaultWarehouseID {
			t.Fatalf("want one record for the default datasource, got %+v", rec.all)
		}
		if rec.all[0].Status != models.SchemaIndexStatusFailed {
			t.Errorf("status = %q, want failed", rec.all[0].Status)
		}
	})
}

// stampSkippedDatasources records the datasources an aborted primary never got
// to — marked failed (with a skip reason), so the roll-up doesn't keep showing
// their prior success as current after a Re-index dropped the shared collection.
func TestStampSkippedDatasources(t *testing.T) {
	ctx := context.Background()
	start := time.Now().Add(-10 * time.Second)
	cause := errors.New("primary: embed failed")

	t.Run("stamps each skipped datasource failed with a skip reason", func(t *testing.T) {
		rec := &fakeRunRecorder{}
		skipped := []models.WarehouseConfig{{ID: "wh_b", Provider: "snowflake"}, {ID: "wh_c", Provider: "bigquery"}}
		stampSkippedDatasources(ctx, rec, "proj-1", "run-1", skipped, start, cause)

		if len(rec.all) != 2 {
			t.Fatalf("recorded %d runs, want one per skipped datasource (2)", len(rec.all))
		}
		for _, r := range rec.all {
			if r.Status != models.SchemaIndexStatusFailed {
				t.Errorf("%s: status = %q, want failed", r.DatasourceID, r.Status)
			}
			if !strings.Contains(r.Error, "skipped") || !strings.Contains(r.Error, "embed failed") {
				t.Errorf("%s: error = %q, want skip reason + cause", r.DatasourceID, r.Error)
			}
			if r.ObjectsIndexed != 0 {
				t.Errorf("%s: skipped run should have zero objects, got %d", r.DatasourceID, r.ObjectsIndexed)
			}
		}
	})

	t.Run("no-op for an empty skip list", func(t *testing.T) {
		rec := &fakeRunRecorder{}
		stampSkippedDatasources(ctx, rec, "proj-1", "run-1", nil, start, cause)
		if len(rec.all) != 0 {
			t.Fatalf("expected no records for empty skip list, got %d", len(rec.all))
		}
	})
}

// warehouseIDOrDefault maps an id-less (default) warehouse to the reserved
// "default" id so warehouse-scoped lookups (discovery search_tables, the schema
// cache) filter on a concrete id instead of reading empty as "all warehouses".
func TestWarehouseIDOrDefault(t *testing.T) {
	if got := warehouseIDOrDefault(models.WarehouseConfig{ID: ""}); got != models.DefaultWarehouseID {
		t.Errorf("empty id = %q, want %q", got, models.DefaultWarehouseID)
	}
	if got := warehouseIDOrDefault(models.WarehouseConfig{ID: "wh_b"}); got != "wh_b" {
		t.Errorf("explicit id = %q, want wh_b", got)
	}
}

// ---------------------------------------------------------------------------
// The two identities a reuse decision compares, which a display name cannot be
// ---------------------------------------------------------------------------

type stubEmbedProvider struct {
	goembedding.Provider
	model string
	dims  int
}

func (s *stubEmbedProvider) ModelName() string { return s.model }
func (s *stubEmbedProvider) Dimensions() int   { return s.dims }

// A model NAME does not identify a deployment. Azure OpenAI returns the model
// while its requests target a configured endpoint and deployment, and a gateway
// alias can serve a different model under the same label — so an identity built
// from the name alone keeps vectors the previous deployment produced.
//
// The width matters most: a reused run does not call EnsureCollection, so a
// deployment of a different width leaves the collection at its old dimension
// and search fails at query time with nothing pointing at the cause.
func TestEmbeddingDeploymentIdentity_SeparatesDeployments(t *testing.T) {
	provider := &stubEmbedProvider{model: "text-embedding-3-large", dims: 3072}

	base := embeddingDeploymentIdentity(goembedding.ProjectConfig{
		Provider: "azure-openai", Model: "text-embedding-3-large",
		Config: map[string]string{"endpoint": "https://a.example", "deployment": "emb-a"},
	}, provider)

	same := embeddingDeploymentIdentity(goembedding.ProjectConfig{
		Provider: "azure-openai", Model: "text-embedding-3-large",
		// Written in the other order: a map's iteration order is not a change.
		Config: map[string]string{"deployment": "emb-a", "endpoint": "https://a.example"},
	}, provider)
	if base != same {
		t.Errorf("the same deployment must give the same identity:\n %s\n %s", base, same)
	}

	for name, cfg := range map[string]goembedding.ProjectConfig{
		"another deployment on the same endpoint": {
			Provider: "azure-openai", Model: "text-embedding-3-large",
			Config: map[string]string{"endpoint": "https://a.example", "deployment": "emb-b"},
		},
		"another endpoint": {
			Provider: "azure-openai", Model: "text-embedding-3-large",
			Config: map[string]string{"endpoint": "https://b.example", "deployment": "emb-a"},
		},
		"another provider": {
			Provider: "openai", Model: "text-embedding-3-large",
			Config: map[string]string{"endpoint": "https://a.example", "deployment": "emb-a"},
		},
	} {
		if got := embeddingDeploymentIdentity(cfg, provider); got == base {
			t.Errorf("%s must give a different identity, got the same: %s", name, got)
		}
	}

	// And a deployment of a different WIDTH, with every label unchanged.
	narrower := embeddingDeploymentIdentity(goembedding.ProjectConfig{
		Provider: "azure-openai", Model: "text-embedding-3-large",
		Config: map[string]string{"endpoint": "https://a.example", "deployment": "emb-a"},
	}, &stubEmbedProvider{model: "text-embedding-3-large", dims: 1536})
	if narrower == base {
		t.Error("a deployment of a different vector width must give a different identity")
	}

	// The configuration is hashed, never recorded: it can hold a key beside an
	// endpoint, and this value is stored and logged.
	if strings.Contains(base, "https://a.example") || strings.Contains(base, "emb-a") {
		t.Errorf("the identity must not carry the configuration verbatim: %s", base)
	}
}

// identityOf builds the provider and asks for the identity of the credential it
// was built with, which is what the index path does. The identity is a function
// because computing it is deliberately slow and only an index run wants it.
func identityOf(t *testing.T, label string, p *models.Project, whID string, secrets *fakeSecretProvider) string {
	t.Helper()
	_, identity, err := initWarehouseProviderWithCredential(context.Background(), p, whID, secrets, "p1")
	if err != nil {
		t.Fatalf("%s: %v", label, err)
	}
	return identity()
}

// The credential fingerprint identifies which identity collected an index's
// sample rows, and is taken from the credential the provider was ACTUALLY
// built with.
//
// Not a second, independent read of the secret: a credential rotating between
// the two reads would have the index collect its samples under the old identity
// while recording the new identity's fingerprint, and every later run would
// then compare equal and go on reusing rows the current, more restricted
// credential was never authorised to read.
func TestInitWarehouseProviderWithCredential_Fingerprint(t *testing.T) {
	key := gowarehouse.CredentialsKey("wh_1")
	proj := func() *models.Project {
		return &models.Project{
			ID: "p1",
			Warehouses: []models.WarehouseConfig{{
				ID: "wh_1", Provider: "test-tabular-source", Datasets: []string{"d1"},
			}},
		}
	}

	secrets := &fakeSecretProvider{store: map[string]string{"p1/" + key: "super-secret-dsn"}}
	got := identityOf(t, "init", proj(), "wh_1", secrets)
	if got == "" {
		t.Fatal("a readable credential must produce a fingerprint")
	}
	if strings.Contains(got, "super-secret-dsn") {
		t.Fatalf("the fingerprint must never carry the credential: %s", got)
	}

	// Stable for the same credential, different for another.
	again := identityOf(t, "init again", proj(), "wh_1", secrets)
	if again != got {
		t.Error("the fingerprint must be stable for an unchanged credential")
	}
	secrets.store["p1/"+key] = "a-more-restricted-dsn"
	swapped := identityOf(t, "init swapped", proj(), "wh_1", secrets)
	if swapped == got {
		t.Fatal("a swapped credential must change the fingerprint; otherwise the index keeps serving rows the previous identity read")
	}

	// A datasource with no stored credential runs on the ambient identity, and
	// answers empty rather than failing — an ordinary shape, not a gap.
	ambient := identityOf(t, "init with no credential", proj(), "wh_1", &fakeSecretProvider{store: map[string]string{}})
	if ambient != "" {
		t.Errorf("an ambient-credential datasource must answer empty, got %q", ambient)
	}
}

// A datasource that NAMES a shared credential is fingerprinted from that slot,
// because that is the credential the provider is built with.
func TestInitWarehouseProviderWithCredential_FollowsASharedSlot(t *testing.T) {
	shared, ok := gowarehouse.SharedCredentialKey("test-tabular-source", "team-warehouse")
	if !ok {
		t.Fatal("expected a legal shared key")
	}
	secrets := &fakeSecretProvider{store: map[string]string{
		"p1/" + shared: "the-shared-dsn",
		"p1/" + gowarehouse.CredentialsKey("wh_1"): "the-derived-dsn",
	}}
	withRef := &models.Project{ID: "p1", Warehouses: []models.WarehouseConfig{{
		ID: "wh_1", Provider: "test-tabular-source", Datasets: []string{"d1"},
		Config: map[string]string{gowarehouse.CredentialRefKey: "team-warehouse"},
	}}}
	plain := &models.Project{ID: "p1", Warehouses: []models.WarehouseConfig{{
		ID: "wh_1", Provider: "test-tabular-source", Datasets: []string{"d1"},
	}}}

	fromShared := identityOf(t, "init with ref", withRef, "wh_1", secrets)
	fromDerived := identityOf(t, "init plain", plain, "wh_1", secrets)
	if fromShared == fromDerived {
		t.Fatal("a datasource naming a shared credential must be fingerprinted from that slot, not its own")
	}
}

// A stored credential the provider does not authenticate with is not an
// identity, even though it is right there in the secret store.
//
// Switching a datasource to an ambient method does not delete the previous
// method's secret — the config panel writes a replacement and never deletes —
// so the stored value outlives the method that needed it. Hashing it would
// record an identity that cannot move when the real one does: re-point the
// deployment at another principal and every later comparison still finds the
// same hash, so the index goes on serving sample rows as if the new principal
// had read them.
func TestInitWarehouseProviderWithCredential_AnIgnoredCredentialIsNotAnIdentity(t *testing.T) {
	secrets := &fakeSecretProvider{store: map[string]string{
		"p1/" + gowarehouse.CredentialsKey("wh_1"): "the-previous-methods-dsn",
	}}
	proj := func(method string) *models.Project {
		return &models.Project{ID: "p1", Warehouses: []models.WarehouseConfig{{
			ID: "wh_1", Provider: "test-tabular-source", Datasets: []string{"d1"},
			Config: map[string]string{gowarehouse.AuthMethodKey: method},
		}}}
	}

	ambient := identityOf(t, "init ambient", proj("ambient"), "wh_1", secrets)
	if ambient != "" {
		t.Errorf("a credential the method ignores must leave the identity unestablished, got %q", ambient)
	}

	// The same datasource, the same stored credential, under the method that
	// does authenticate with it — so the empty answer above is the method's
	// doing and not a broken read.
	withCred := identityOf(t, "init password", proj("password"), "wh_1", secrets)
	if withCred == "" {
		t.Error("a credential the method authenticates with must produce a fingerprint")
	}

	// A method the provider does not declare cannot be reasoned about, so it
	// answers the same way an ambient one does rather than assuming.
	unknown := identityOf(t, "init undeclared", proj("invented"), "wh_1", secrets)
	if unknown != "" {
		t.Errorf("an undeclared method must leave the identity unestablished, got %q", unknown)
	}
}

// A deployment whose vector width is not known yields NO identity, which
// declines reuse.
//
// A provider reports 0 when the deployment leaves dimensions blank for
// automatic detection — LiteLLM does — and the real width is only learned by
// probing, which happens after the reuse decision and which a run that keeps its
// index deliberately does not do. So repointing a proxy alias at a model of a
// different width would leave every part of an identity built from labels
// unchanged, and search would then fail against a collection of the old width.
func TestEmbeddingDeploymentIdentity_UnknownWidthHasNoIdentity(t *testing.T) {
	cfg := goembedding.ProjectConfig{
		Provider: "litellm", Model: "text-embedding-3-large",
		Config: map[string]string{"base_url": "https://gateway.example"},
	}
	if got := embeddingDeploymentIdentity(cfg, &stubEmbedProvider{model: "text-embedding-3-large", dims: 0}); got != "" {
		t.Fatalf("an unknown width must yield no identity, got %q", got)
	}
	if got := embeddingDeploymentIdentity(cfg, &stubEmbedProvider{model: "text-embedding-3-large", dims: 3072}); got == "" {
		t.Fatal("a known width must yield an identity")
	}
}

// The recorded identity is a password hash, not a digest of the credential.
//
// For the password auth methods the stored credential IS the password, and a
// deployment keeping its secrets in a provider-backed store deliberately keeps
// them out of MongoDB. A plain SHA-256 put a verifier there: offline,
// wordlist-speed, and — being deterministic and unsalted — equal across every
// project that shares a password.
func TestCredentialFingerprint_IsNotADigestOfTheCredential(t *testing.T) {
	const password = "hunter2"
	got := credentialFingerprint("p1", "wh_1", "postgres", password)

	if got == "" {
		t.Fatal("a credential must produce an identity")
	}
	if strings.Contains(got, password) {
		t.Fatalf("the identity must never carry the credential: %s", got)
	}
	digest := sha256.Sum256([]byte(password))
	if strings.Contains(got, hex.EncodeToString(digest[:])) {
		t.Error("the identity must not be a digest of the credential; a database dump would then be a password verifier")
	}
	if !strings.HasPrefix(got, "a2:") {
		t.Errorf("the identity must name the function that produced it, so a change of parameters is explicable: %s", got)
	}

	// Salted per datasource: the same password in two projects, or on two
	// datasources, must not compare equal — equal fingerprints would say "these
	// share a credential" to anyone reading the collection, and one
	// precomputation would cover every row.
	if credentialFingerprint("p2", "wh_1", "postgres", password) == got {
		t.Error("the same credential in another project must not produce the same identity")
	}
	if credentialFingerprint("p1", "wh_2", "postgres", password) == got {
		t.Error("the same credential on another datasource must not produce the same identity")
	}

	// And it still answers the question it exists for.
	if credentialFingerprint("p1", "wh_1", "postgres", password) != got {
		t.Error("the identity must be stable for an unchanged credential")
	}
	if credentialFingerprint("p1", "wh_1", "postgres", "hunter3") == got {
		t.Error("a changed credential must change the identity")
	}
}

// --- the withdrawal of a failed secondary -----------------------------------

type fakeRetraction struct {
	cleared     int
	savedEmpty  int
	clearErr    error
	saveErr     error
	savedRefs   []string
	savedHashes []string
}

func (f *fakeRetraction) Clear(_ context.Context, _, _, hash string) error {
	f.cleared++
	f.savedHashes = append(f.savedHashes, hash)
	return f.clearErr
}

func (f *fakeRetraction) SaveCatalog(_ context.Context, _, _, _ string, refs, _ []string) error {
	if len(refs) == 0 {
		f.savedEmpty++
	}
	f.savedRefs = append(f.savedRefs, refs...)
	return f.saveErr
}

// A secondary that fails to index has what it cached withdrawn, and a
// withdrawal that cannot clear the CACHE is an error — not a log line.
//
// The project would otherwise finish `ready` while that datasource's previous
// sample rows stay readable under an unchanged configuration hash, after a
// credential it can no longer use. Nothing else clears them: an ordinary
// re-index no longer empties the cache up front.
func TestRetractDatasource(t *testing.T) {
	wh := models.WarehouseConfig{ID: "wh_b", Provider: "test-tabular-source", Datasets: []string{"d1"}}

	t.Run("clears the cache and the record", func(t *testing.T) {
		f := &fakeRetraction{}
		if err := retractDatasource(context.Background(), f, f, nil, "p1", wh); err != nil {
			t.Fatalf("retractDatasource: %v", err)
		}
		if f.cleared != 1 {
			t.Errorf("the recorded structure must go with what it describes: %d clears", f.cleared)
		}
		if f.savedEmpty != 1 {
			t.Errorf("an empty save is how this cache is told the datasource offers nothing: %d", f.savedEmpty)
		}
	})

	t.Run("a cache that cannot be cleared is an error", func(t *testing.T) {
		f := &fakeRetraction{saveErr: errors.New("connection reset by peer")}
		err := retractDatasource(context.Background(), f, f, nil, "p1", wh)
		if err == nil {
			t.Fatal("a cache that cannot be cleared must fail the run; the project would otherwise be ready over rows this run could not withdraw")
		}
		if !strings.Contains(err.Error(), "sample rows") {
			t.Errorf("the error must say what stays readable: %v", err)
		}
	})

	t.Run("a record that cannot be cleared is not", func(t *testing.T) {
		// Belt and braces: a datasource with no cache is rebuilt whatever its
		// record says, so this one stays a warning.
		f := &fakeRetraction{clearErr: errors.New("connection reset by peer")}
		if err := retractDatasource(context.Background(), f, f, nil, "p1", wh); err != nil {
			t.Fatalf("a failed record clear must not fail the run: %v", err)
		}
		if f.savedEmpty != 1 {
			t.Error("the cache must still be cleared when the record could not be")
		}
	})
}
