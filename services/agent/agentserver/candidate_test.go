package agentserver

import (
	"context"
	"strings"
	"testing"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

// buildFromCandidate applies a candidate and builds the warehouse from the
// result, returning the config the provider factory received.
func buildFromCandidate(t *testing.T, project *models.Project, warehouseID string, c *warehouseCandidate, secrets *fakeSecretProvider) (candidateRun, gowarehouse.ProviderConfig) {
	t.Helper()
	run, err := applyWarehouseCandidate(project, warehouseID, c, secrets, "p1")
	if err != nil {
		t.Fatalf("applyWarehouseCandidate: %v", err)
	}
	capturedMu.Lock()
	captured = nil
	capturedMu.Unlock()
	_, _ = buildWarehouseProvider(context.Background(), run.project, run.warehouseID, run.secrets, "p1", false) //nolint:errcheck // the stub factory returns nil; the config is the assertion
	capturedMu.Lock()
	defer capturedMu.Unlock()
	if captured == nil {
		t.Fatal("the provider factory was never reached")
	}
	return run, captured
}

func savedProject() *models.Project {
	return &models.Project{
		ID: "p1",
		Warehouses: []models.WarehouseConfig{
			{ID: "default", Label: "Main", Provider: "test-capture-source", Config: map[string]string{"host": "saved.example.com"}},
			{ID: "wh_2", Provider: "test-capture-source", Config: map[string]string{"host": "second.example.com"}},
		},
	}
}

func savedSecrets() *fakeSecretProvider {
	return &fakeSecretProvider{store: map[string]string{
		"p1/" + gowarehouse.CredentialsKey("default"): "saved-password",
		"p1/" + gowarehouse.CredentialsKey("wh_2"):    "second-password",
		"p1/unrelated": "unrelated-value",
	}}
}

func candidate(credential string) *warehouseCandidate {
	return &warehouseCandidate{
		ID:        "c1",
		ProjectID: "p1",
		Warehouse: models.WarehouseConfig{
			Provider: "test-capture-source",
			Datasets: []string{"sales"},
			Config:   map[string]string{"host": "new.example.com"},
		},
		Credential: credential,
	}
}

func TestCandidate_ConfigAndCredentialReplaceTheSavedOnes(t *testing.T) {
	project := savedProject()
	run, cfg := buildFromCandidate(t, project, "", candidate("typed-password"), savedSecrets())

	if cfg["host"] != "new.example.com" || cfg["dataset"] != "sales" {
		t.Fatalf("config = %v, want the candidate's host and dataset", cfg)
	}
	if cfg["credentials_json"] != "typed-password" {
		t.Fatalf("credentials_json = %q, want the typed credential", cfg["credentials_json"])
	}
	if run.warehouseID != "default" {
		t.Fatalf("warehouse under test = %q, want the primary", run.warehouseID)
	}
	if wh, _ := run.project.WarehouseByID("default"); wh.Label != "Main" {
		t.Fatalf("the saved warehouse's label was lost: %+v", wh)
	}
	// The typed credential answers for that one key only.
	if v, _ := run.secrets.Get(context.Background(), "p1", "unrelated"); v != "unrelated-value" {
		t.Fatalf("another secret read = %q, want the stored value", v)
	}
	// The loaded project is left as it was.
	if project.Warehouses[0].Config["host"] != "saved.example.com" {
		t.Fatal("applying a candidate changed the loaded project")
	}
}

func TestCandidate_EmptyCredentialKeepsTheSavedOne(t *testing.T) {
	_, cfg := buildFromCandidate(t, savedProject(), "wh_2", candidate(""), savedSecrets())
	if cfg["host"] != "new.example.com" {
		t.Fatalf("host = %q, want the candidate's", cfg["host"])
	}
	if cfg["credentials_json"] != "second-password" {
		t.Fatalf("credentials_json = %q, want the credential saved for wh_2", cfg["credentials_json"])
	}
}

func TestCandidate_IsThePrimaryOfAProjectWithNoWarehouse(t *testing.T) {
	run, cfg := buildFromCandidate(t, &models.Project{ID: "p1"}, "", candidate("typed-password"), &fakeSecretProvider{store: map[string]string{}})
	if run.warehouseID != models.DefaultWarehouseID || cfg["host"] != "new.example.com" || cfg["credentials_json"] != "typed-password" {
		t.Fatalf("warehouse %q, config %v: want the candidate as the primary", run.warehouseID, cfg)
	}
}

func TestCandidate_UnknownWarehouseIsRefused(t *testing.T) {
	if _, err := applyWarehouseCandidate(savedProject(), "wh_missing", candidate("x"), savedSecrets(), "p1"); err == nil {
		t.Fatal("want a refusal for a data source the project does not have")
	}
}

// fakeCandidates answers FindOne the way Mongo would: a document matches only
// when every field of the filter does.
type fakeCandidates struct{ docs []warehouseCandidate }

func (f fakeCandidates) FindOne(_ context.Context, filter interface{}, _ ...*options.FindOneOptions) *mongo.SingleResult {
	m, _ := filter.(bson.M)
	for _, d := range f.docs {
		fields := map[string]string{"_id": d.ID, "project_id": d.ProjectID, "warehouse_id": d.WarehouseID}
		match := true
		for k, v := range m {
			if fields[k] != v {
				match = false
			}
		}
		if match {
			return mongo.NewSingleResultFromDocument(d, nil, nil)
		}
	}
	return mongo.NewSingleResultFromDocument(bson.D{}, mongo.ErrNoDocuments, nil)
}

func TestCandidate_StoredForAnotherProjectIsRefused(t *testing.T) {
	other := *candidate("their-password")
	other.ProjectID = "p2"
	col := fakeCandidates{docs: []warehouseCandidate{other}}

	if _, err := loadWarehouseCandidate(context.Background(), col, "c1", "p1"); err == nil || !strings.Contains(err.Error(), "not found") {
		t.Fatalf("err = %v, want not found for another project's candidate", err)
	}
	got, err := loadWarehouseCandidate(context.Background(), col, "c1", "p2")
	if err != nil || got.Credential != "their-password" || got.Warehouse.Config["host"] != "new.example.com" {
		t.Fatalf("its own project reads it back: got %+v %v", got, err)
	}
}

// A connection being set up has no datasets chosen yet; listing its schemas is
// how they get chosen, so that build skips the requirement a saved one keeps.
func TestBuildWarehouseProvider_DatasetRequirementCanBeSkipped(t *testing.T) {
	project := &models.Project{ID: "p1", Warehouses: []models.WarehouseConfig{{ID: "wh_1", Provider: "test-tabular-source"}}}
	_, err := buildWarehouseProvider(context.Background(), project, "wh_1", &fakeSecretProvider{}, "p1", false)
	if err != nil && strings.Contains(err.Error(), "no datasets configured") {
		t.Fatalf("a connection being set up was asked for a dataset: %v", err)
	}
}

func TestPrepareWarehouse_WithoutACandidateUsesTheSavedOne(t *testing.T) {
	secrets := savedSecrets()

	run, err := prepareWarehouse(context.Background(), nil, savedProject(), "", "", secrets, "p1")
	if err != nil || run.warehouseID != "default" || run.secrets != secrets {
		t.Fatalf("primary: run %+v, err %v", run, err)
	}
	run, err = prepareWarehouse(context.Background(), nil, savedProject(), "wh_2", "", secrets, "p1")
	if err != nil || run.warehouseID != "wh_2" {
		t.Fatalf("named: run %+v, err %v", run, err)
	}
	if _, err := prepareWarehouse(context.Background(), nil, savedProject(), "wh_missing", "", secrets, "p1"); err == nil {
		t.Fatal("want a refusal for a data source the project does not have")
	}
}

func TestCandidate_WithoutAProviderIsRefused(t *testing.T) {
	c := candidate("x")
	c.Warehouse.Provider = ""
	if _, err := applyWarehouseCandidate(savedProject(), "", c, savedSecrets(), "p1"); err == nil {
		t.Fatal("want a refusal for a candidate that names no provider")
	}
}

func TestCandidate_StoredForAnotherDataSourceIsRefused(t *testing.T) {
	c := candidate("x")
	c.WarehouseID = "wh_2"
	if _, err := applyWarehouseCandidate(savedProject(), "default", c, savedSecrets(), "p1"); err == nil {
		t.Fatal("want a refusal for a candidate stored for another data source")
	}
}
