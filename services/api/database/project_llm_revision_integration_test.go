//go:build integration

package database

import (
	"context"
	"errors"
	"fmt"
	"testing"

	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	"github.com/decisionbox-io/decisionbox/services/api/models"
)

// The LLM configuration's conditional write, against real MongoDB.
//
// Every property here is a property of the UPDATE DOCUMENT — a filter on the
// stored revision, an $inc rather than a $set, and a $set that omits keys —
// so a fake repository can only restate what it was told. These were the
// findings a review reproduced against Mongo rather than reasoned about.

func revisionFixture(t *testing.T, repo *ProjectRepository, name string) *models.Project {
	t.Helper()
	p := &models.Project{Name: name, Domain: "retail", Status: "active"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock"},
	}
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
	}
	p.LLMConfigVersion = llmlayer.ConfigVersion
	if err := repo.Create(context.Background(), p); err != nil {
		t.Fatalf("Create: %v", err)
	}
	return p
}

func TestInteg_ProjectWrite_RevisionAdvancesInsideTheWrite(t *testing.T) {
	ctx := context.Background()
	repo := NewProjectRepository(testDB)
	p := revisionFixture(t, repo, "revision-inc")

	// Two writers that both read revision 0 and compute different
	// configurations. Setting the revision from a value either one computed
	// would publish both configurations under revision 1, and an editor
	// holding the first would then pass the precondition against the second.
	first, err := repo.GetByID(ctx, p.ID)
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	second, err := repo.GetByID(ctx, p.ID)
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}

	first.LayerModels[llmlayer.DefaultLayer] = llmlayer.LayerModel{
		ProviderID: llmlayer.DefaultProviderID, Model: "sonnet",
	}
	if err := repo.UpdateProjectWrite(ctx, p.ID, first, ProjectWriteOptions{
		AdvanceLLMConfigRevision: true,
	}); err != nil {
		t.Fatalf("first write: %v", err)
	}

	second.LayerModels[llmlayer.DefaultLayer] = llmlayer.LayerModel{
		ProviderID: llmlayer.DefaultProviderID, Model: "haiku",
	}
	if err := repo.UpdateProjectWrite(ctx, p.ID, second, ProjectWriteOptions{
		AdvanceLLMConfigRevision: true,
	}); err != nil {
		t.Fatalf("second write: %v", err)
	}

	stored, err := repo.GetByID(ctx, p.ID)
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	if stored.LLMConfigRevision != 2 {
		t.Fatalf("revision = %d after two changing writes, want 2 — one each", stored.LLMConfigRevision)
	}
	if got := stored.LayerModels[llmlayer.DefaultLayer].Model; got != "haiku" {
		t.Fatalf("model = %q, want the second write", got)
	}

	// So the editor holding the FIRST write's revision is stale, and the
	// precondition says so instead of letting it overwrite.
	stale := 1
	first.LayerModels[llmlayer.DefaultLayer] = llmlayer.LayerModel{
		ProviderID: llmlayer.DefaultProviderID, Model: "sonnet",
	}
	err = repo.UpdateProjectWrite(ctx, p.ID, first, ProjectWriteOptions{
		ExpectLLMConfigRevision: &stale,
	})
	if !errors.Is(err, ErrLLMConfigRevisionConflict) {
		t.Fatalf("a write at revision 1 = %v, want a conflict", err)
	}
	stored, _ = repo.GetByID(ctx, p.ID)
	if got := stored.LayerModels[llmlayer.DefaultLayer].Model; got != "haiku" {
		t.Errorf("model = %q, want the refused write to have changed nothing", got)
	}
}

func TestInteg_ProjectWrite_RevisionPinMatchesTheStoredValue(t *testing.T) {
	ctx := context.Background()
	repo := NewProjectRepository(testDB)
	p := revisionFixture(t, repo, "revision-pin")

	// A project that has never been written since the field existed carries
	// no revision at all, so the filter has to accept both spellings of zero.
	zero := 0
	if err := repo.UpdateProjectWrite(ctx, p.ID, p, ProjectWriteOptions{
		ExpectLLMConfigRevision: &zero,
	}); err != nil {
		t.Fatalf("a write pinned at zero against an absent field = %v, want it applied", err)
	}

	if err := repo.UpdateProjectWrite(ctx, p.ID, p, ProjectWriteOptions{
		AdvanceLLMConfigRevision: true,
	}); err != nil {
		t.Fatalf("advance: %v", err)
	}
	one := 1
	if err := repo.UpdateProjectWrite(ctx, p.ID, p, ProjectWriteOptions{
		ExpectLLMConfigRevision: &one,
	}); err != nil {
		t.Fatalf("a write pinned at the stored revision = %v, want it applied", err)
	}
	if err := repo.UpdateProjectWrite(ctx, p.ID, p, ProjectWriteOptions{
		ExpectLLMConfigRevision: &zero,
	}); !errors.Is(err, ErrLLMConfigRevisionConflict) {
		t.Fatalf("a write pinned at zero against revision 1 = %v, want a conflict", err)
	}
}

// A write carries only the fields its request CHANGED, for every field — not
// a list someone remembered.
//
// This document is written whole by default, so a write made from a stale
// read replays its own copy of everything it did not touch. That is one
// hazard with as many entrances as there are fields and callers, and it was
// found one entrance at a time over several review rounds. Diffing against
// what the caller read closes all of them, so this test varies the field
// rather than the caller.
func TestInteg_ProjectWrite_CarriesOnlyWhatTheRequestChanged(t *testing.T) {
	ctx := context.Background()
	repo := NewProjectRepository(testDB)
	p := revisionFixture(t, repo, "revision-leave-alone")

	// A writer reads the project, then someone else changes the models.
	renamer, err := repo.GetByID(ctx, p.ID)
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}

	editor, _ := repo.GetByID(ctx, p.ID)
	editor.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer:     {ProviderID: llmlayer.DefaultProviderID, Model: "haiku"},
		llmlayer.LayerExploration: {ProviderID: llmlayer.DefaultProviderID, Model: "haiku"},
	}
	if err := repo.UpdateProjectWrite(ctx, p.ID, editor, ProjectWriteOptions{
		AdvanceLLMConfigRevision: true,
	}); err != nil {
		t.Fatalf("editor: %v", err)
	}

	// The rename lands second, holding the OLD configuration.
	baseline, err := CaptureProjectBaseline(renamer)
	if err != nil {
		t.Fatalf("CaptureProjectBaseline: %v", err)
	}
	renamer.Name = "renamed from a stale read"
	if err := repo.UpdateProjectWrite(ctx, p.ID, renamer, ProjectWriteOptions{
		Baseline: baseline,
	}); err != nil {
		t.Fatalf("rename: %v", err)
	}

	stored, err := repo.GetByID(ctx, p.ID)
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	if stored.Name != "renamed from a stale read" {
		t.Errorf("name = %q, want the rename applied", stored.Name)
	}
	if _, ok := stored.LayerModels[llmlayer.LayerExploration]; !ok {
		t.Errorf("layer_models = %+v, want the editor's override kept", stored.LayerModels)
	}
	if got := stored.LayerModels[llmlayer.DefaultLayer].Model; got != "haiku" {
		t.Errorf("default model = %q, want the editor's change kept", got)
	}
	if stored.LLMConfigRevision != 1 {
		t.Errorf("revision = %d, want the rename to have left it at 1", stored.LLMConfigRevision)
	}
}

// And the ordinary path still writes the configuration, so the option is a
// narrowing rather than a new default.
func TestInteg_ProjectWrite_StillWritesTheConfigurationByDefault(t *testing.T) {
	ctx := context.Background()
	repo := NewProjectRepository(testDB)
	p := revisionFixture(t, repo, "revision-default-path")

	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "sonnet"},
	}
	if err := repo.Update(ctx, p.ID, p); err != nil {
		t.Fatalf("Update: %v", err)
	}
	stored, _ := repo.GetByID(ctx, p.ID)
	if got := stored.LayerModels[llmlayer.DefaultLayer].Model; got != "sonnet" {
		t.Errorf("model = %q, want the plain Update to have written it", got)
	}
}

// The revision a write REPORTS must be the one it stored. Computing it in two
// layers meant a successful save reported one ahead of the truth, and the
// next save pinned to it got a conflict it had not earned.
func TestInteg_ProjectWrite_ReportsTheStoredRevision(t *testing.T) {
	ctx := context.Background()
	repo := NewProjectRepository(testDB)
	p := revisionFixture(t, repo, "revision-reported")

	for i, model := range []string{"sonnet", "haiku", "opus-2"} {
		p.LayerModels[llmlayer.DefaultLayer] = llmlayer.LayerModel{
			ProviderID: llmlayer.DefaultProviderID, Model: model,
		}
		if err := repo.UpdateProjectWrite(ctx, p.ID, p, ProjectWriteOptions{
			AdvanceLLMConfigRevision: true,
		}); err != nil {
			t.Fatalf("write %d: %v", i, err)
		}
		stored, err := repo.GetByID(ctx, p.ID)
		if err != nil {
			t.Fatalf("GetByID: %v", err)
		}
		if p.LLMConfigRevision != stored.LLMConfigRevision {
			t.Fatalf("write %d reported revision %d while %d is stored",
				i, p.LLMConfigRevision, stored.LLMConfigRevision)
		}
		if p.LLMConfigRevision != i+1 {
			t.Fatalf("write %d reported revision %d, want %d — one per change",
				i, p.LLMConfigRevision, i+1)
		}

		// And a write pinned to what the last one reported is accepted,
		// which is the sequence a settings page performs.
		pin := p.LLMConfigRevision
		if err := repo.UpdateProjectWrite(ctx, p.ID, p, ProjectWriteOptions{
			ExpectLLMConfigRevision: &pin,
		}); err != nil {
			t.Fatalf("a write pinned to the reported revision = %v, want it applied", err)
		}
	}
}

// The caller's struct is its own JSON response, and the handler derives
// llm_config_required from it — so a write that deliberately leaves the
// configuration alone must hand back what the DATABASE kept, not the copy
// this request was holding.
func TestInteg_ProjectWrite_ReportsTheKeptConfiguration(t *testing.T) {
	ctx := context.Background()
	repo := NewProjectRepository(testDB)
	p := revisionFixture(t, repo, "revision-kept-config")

	// A renamer reads the project...
	renamer, err := repo.GetByID(ctx, p.ID)
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	// ...then an editor changes the models and advances the revision.
	editor, _ := repo.GetByID(ctx, p.ID)
	editor.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer:     {ProviderID: llmlayer.DefaultProviderID, Model: "haiku"},
		llmlayer.LayerExploration: {ProviderID: llmlayer.DefaultProviderID, Model: "haiku"},
	}
	if err := repo.UpdateProjectWrite(ctx, p.ID, editor, ProjectWriteOptions{
		AdvanceLLMConfigRevision: true,
	}); err != nil {
		t.Fatalf("editor: %v", err)
	}

	baseline, err := CaptureProjectBaseline(renamer)
	if err != nil {
		t.Fatalf("CaptureProjectBaseline: %v", err)
	}
	renamer.Name = "renamed"
	if err := repo.UpdateProjectWrite(ctx, p.ID, renamer, ProjectWriteOptions{
		Baseline: baseline,
	}); err != nil {
		t.Fatalf("rename: %v", err)
	}

	// The struct the handler will answer with carries the editor's
	// configuration, not the one the rename was holding.
	if got := renamer.LayerModels[llmlayer.DefaultLayer].Model; got != "haiku" {
		t.Errorf("response model = %q, want the configuration the database kept", got)
	}
	if _, ok := renamer.LayerModels[llmlayer.LayerExploration]; !ok {
		t.Errorf("response layer_models = %+v, want the editor's override", renamer.LayerModels)
	}
	if renamer.LLMConfigRevision != 1 {
		t.Errorf("response revision = %d, want the stored 1", renamer.LLMConfigRevision)
	}
	if !renamer.LLMConfigured() {
		t.Error("the response says the project still needs setup, moments after it was configured")
	}
}

// The same property, over the FIELDS rather than over the callers: whatever
// one request changes, a concurrent request that changed something else keeps
// its own change. Stated once, for the whole document.
func TestInteg_ProjectWrite_ConcurrentWritesKeepEachOthersFields(t *testing.T) {
	ctx := context.Background()
	repo := NewProjectRepository(testDB)

	cases := []struct {
		name                string
		mine                func(*models.Project)
		yours               func(*models.Project)
		mineKept, yoursKept func(*models.Project) bool
	}{
		{
			name: "a rename against an LLM edit",
			mine: func(p *models.Project) { p.Name = "mine" },
			yours: func(p *models.Project) {
				p.LayerModels[llmlayer.DefaultLayer] = llmlayer.LayerModel{ProviderID: llmlayer.DefaultProviderID, Model: "yours"}
			},
			mineKept:  func(p *models.Project) bool { return p.Name == "mine" },
			yoursKept: func(p *models.Project) bool { return p.LayerModels[llmlayer.DefaultLayer].Model == "yours" },
		},
		{
			name: "a prompts edit against an LLM edit",
			mine: func(p *models.Project) { p.Prompts = &models.ProjectPrompts{Exploration: "mine"} },
			yours: func(p *models.Project) {
				p.LLMProviders = []llmlayer.ProviderEntry{{ID: llmlayer.DefaultProviderID, Provider: "ollama"}}
			},
			mineKept: func(p *models.Project) bool { return p.Prompts != nil && p.Prompts.Exploration == "mine" },
			yoursKept: func(p *models.Project) bool {
				return len(p.LLMProviders) == 1 && p.LLMProviders[0].Provider == "ollama"
			},
		},
		{
			name: "an LLM edit against a rename",
			mine: func(p *models.Project) {
				p.LayerModels[llmlayer.DefaultLayer] = llmlayer.LayerModel{ProviderID: llmlayer.DefaultProviderID, Model: "mine"}
			},
			yours:     func(p *models.Project) { p.Name = "yours" },
			mineKept:  func(p *models.Project) bool { return p.LayerModels[llmlayer.DefaultLayer].Model == "mine" },
			yoursKept: func(p *models.Project) bool { return p.Name == "yours" },
		},
		{
			name:      "a domain edit against a warehouse edit",
			mine:      func(p *models.Project) { p.Category = "mine" },
			yours:     func(p *models.Project) { p.Warehouse = models.WarehouseConfig{Provider: "snowflake"} },
			mineKept:  func(p *models.Project) bool { return p.Category == "mine" },
			yoursKept: func(p *models.Project) bool { return p.Warehouse.Provider == "snowflake" },
		},
	}

	for i, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p := revisionFixture(t, repo, fmt.Sprintf("scoped-write-%d", i))

			// Both read the project.
			mine, err := repo.GetByID(ctx, p.ID)
			if err != nil {
				t.Fatalf("GetByID: %v", err)
			}
			// Through the real helper, DEEP: the mutations below write
			// into maps and slices, so a shallow copy would move with them
			// and this test would pass while the diff dropped the edit.
			myBaseline, err := CaptureProjectBaseline(mine)
			if err != nil {
				t.Fatalf("CaptureProjectBaseline: %v", err)
			}
			yours, _ := repo.GetByID(ctx, p.ID)
			yourBaseline, err := CaptureProjectBaseline(yours)
			if err != nil {
				t.Fatalf("CaptureProjectBaseline: %v", err)
			}

			// Yours lands first.
			c.yours(yours)
			if err := repo.UpdateProjectWrite(ctx, p.ID, yours, ProjectWriteOptions{Baseline: yourBaseline}); err != nil {
				t.Fatalf("yours: %v", err)
			}
			// Mine lands second, from the older read.
			c.mine(mine)
			if err := repo.UpdateProjectWrite(ctx, p.ID, mine, ProjectWriteOptions{Baseline: myBaseline}); err != nil {
				t.Fatalf("mine: %v", err)
			}

			stored, err := repo.GetByID(ctx, p.ID)
			if err != nil {
				t.Fatalf("GetByID: %v", err)
			}
			if !c.mineKept(stored) {
				t.Errorf("the second write's own change was lost: %+v", stored)
			}
			if !c.yoursKept(stored) {
				t.Errorf("the second write reverted the first one's change: %+v", stored)
			}
			// And the response the second writer answers with is the stored
			// truth, not the copy it was holding.
			if !c.yoursKept(mine) {
				t.Errorf("the response holds a stale copy: %+v", mine)
			}
		})
	}
}

// A SHALLOW baseline is the mistake this helper exists to prevent, and it
// fails in the direction that loses data silently — so the property is
// pinned: the captured copy must not move when the project is mutated in
// place afterwards.
func TestInteg_CaptureProjectBaseline_IsDeep(t *testing.T) {
	p := &models.Project{Name: "deep", Domain: "retail"}
	p.LLMProviders = []llmlayer.ProviderEntry{
		{ID: llmlayer.DefaultProviderID, Provider: "bedrock", Config: map[string]string{"region": "us-east-1"}},
	}
	p.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
	}
	p.Profile = map[string]interface{}{"k": "v"}

	baseline, err := CaptureProjectBaseline(p)
	if err != nil {
		t.Fatalf("CaptureProjectBaseline: %v", err)
	}

	// Exactly what the merge does: writes through the maps and slices it was
	// handed, rather than replacing them.
	p.LLMProviders[0].Provider = "ollama"
	p.LLMProviders[0].Config["region"] = "eu-west-1"
	p.LayerModels[llmlayer.DefaultLayer] = llmlayer.LayerModel{ProviderID: llmlayer.DefaultProviderID, Model: "haiku"}
	p.Profile["k"] = "changed"

	if baseline.LLMProviders[0].Provider != "bedrock" {
		t.Error("the baseline's provider moved with the project")
	}
	if baseline.LLMProviders[0].Config["region"] != "us-east-1" {
		t.Error("the baseline's connection config moved with the project")
	}
	if baseline.LayerModels[llmlayer.DefaultLayer].Model != "opus" {
		t.Error("the baseline's layer models moved with the project")
	}
	if baseline.Profile["k"] != "v" {
		t.Error("the baseline's profile moved with the project")
	}
}

// A removal is only this request's to make if it had something to remove.
//
// clearedProjectFields asks "is this field empty in what I am about to
// write", which on a stale read is also true of a field that was empty when
// the request READ the project and has been filled since. Unsetting that
// deletes someone else's new value, and a deletion leaves nothing behind.
func TestInteg_ProjectWrite_DoesNotRemoveWhatItNeverHad(t *testing.T) {
	ctx := context.Background()
	repo := NewProjectRepository(testDB)

	// An UNCONFIGURED project: no entries, no rows, no version.
	p := &models.Project{Name: "unset-scope", Domain: "retail", Status: "active"}
	p.LLM = models.LLMConfig{Provider: "bedrock", Model: "opus"}
	if err := repo.Create(ctx, p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	// A renamer reads it while it is still unconfigured.
	renamer, err := repo.GetByID(ctx, p.ID)
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	renamerBaseline, err := CaptureProjectBaseline(renamer)
	if err != nil {
		t.Fatalf("CaptureProjectBaseline: %v", err)
	}

	// Its first configuration save lands.
	editor, _ := repo.GetByID(ctx, p.ID)
	editorBaseline, _ := CaptureProjectBaseline(editor)
	editor.LLMProviders = []llmlayer.ProviderEntry{{ID: llmlayer.DefaultProviderID, Provider: "bedrock"}}
	editor.LayerModels = map[string]llmlayer.LayerModel{
		llmlayer.DefaultLayer: {ProviderID: llmlayer.DefaultProviderID, Model: "opus"},
	}
	editor.LLMConfigVersion = llmlayer.ConfigVersion
	if err := repo.UpdateProjectWrite(ctx, p.ID, editor, ProjectWriteOptions{
		Baseline:                 editorBaseline,
		AdvanceLLMConfigRevision: true,
	}); err != nil {
		t.Fatalf("editor: %v", err)
	}

	// The rename lands second, still holding the unconfigured project.
	renamer.Name = "renamed"
	if err := repo.UpdateProjectWrite(ctx, p.ID, renamer, ProjectWriteOptions{
		Baseline: renamerBaseline,
	}); err != nil {
		t.Fatalf("rename: %v", err)
	}

	stored, err := repo.GetByID(ctx, p.ID)
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	if stored.Name != "renamed" {
		t.Errorf("name = %q, want the rename applied", stored.Name)
	}
	if len(stored.LLMProviders) == 0 {
		t.Error("the rename erased the connections its first save had just stored")
	}
	if len(stored.LayerModels) == 0 {
		t.Error("the rename erased the layer rows its first save had just stored")
	}
	if stored.LLMConfigVersion != llmlayer.ConfigVersion {
		t.Errorf("llm_config_version = %d, want the project left configured", stored.LLMConfigVersion)
	}
}

// And a request that genuinely CLEARS a field it read still clears it.
func TestInteg_ProjectWrite_StillRemovesWhatTheRequestCleared(t *testing.T) {
	ctx := context.Background()
	repo := NewProjectRepository(testDB)
	p := revisionFixture(t, repo, "unset-still-works")
	p.BlurbLLM = &models.BlurbLLMConfig{Provider: "openai", Model: "gpt-4o-mini"}
	if err := repo.Update(ctx, p.ID, p); err != nil {
		t.Fatalf("seed blurb: %v", err)
	}

	clearer, err := repo.GetByID(ctx, p.ID)
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	baseline, err := CaptureProjectBaseline(clearer)
	if err != nil {
		t.Fatalf("CaptureProjectBaseline: %v", err)
	}
	clearer.BlurbLLM = nil
	if err := repo.UpdateProjectWrite(ctx, p.ID, clearer, ProjectWriteOptions{Baseline: baseline}); err != nil {
		t.Fatalf("clear: %v", err)
	}

	stored, _ := repo.GetByID(ctx, p.ID)
	if stored.BlurbLLM != nil {
		t.Errorf("blurb_llm = %+v, want the clear applied", stored.BlurbLLM)
	}
}
