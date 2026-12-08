package llm

import (
	"sync"
	"testing"
)

var (
	onceImageProviders sync.Once
	// imageHookCfg records the cfg the test hook was last handed.
	imageHookCfg ProviderConfig
)

// registerImageProviders registers one provider whose ImageInput hook
// answers from the catalog and records the cfg it was handed, and one that
// declares no hook at all.
func registerImageProviders(t *testing.T) {
	t.Helper()
	onceImageProviders.Do(func() {
		RegisterWithMeta("test-images-hook", mockFactory, ProviderMeta{
			Models: []ModelEntry{
				{ID: "vision", Aliases: []string{"vision-latest"}, MaxOutputTokens: 1, ImageInput: true},
				{ID: "text-only", MaxOutputTokens: 1},
			},
			ImageInput: func(model string, cfg ProviderConfig) bool {
				imageHookCfg = cfg
				m, _ := GetProviderMeta("test-images-hook")
				return m.ImageInputFor(model)
			},
		})
		RegisterWithMeta("test-images-nohook", mockFactory, ProviderMeta{})
	})
}

func TestSupportsImages_ProviderAnswer(t *testing.T) {
	registerImageProviders(t)
	cases := []struct {
		provider, model string
		want            bool
	}{
		{"test-images-hook", "vision", true},
		{"test-images-hook", "vision-latest", true}, // alias resolves to the row
		{"test-images-hook", "text-only", false},
		{"test-images-hook", "uncatalogued", false},
		{"test-images-nohook", "anything", false}, // nil hook means never
		{"not-registered", "vision", false},
	}
	for _, c := range cases {
		if got := SupportsImages(c.provider, c.model, nil); got != c.want {
			t.Errorf("SupportsImages(%q, %q) = %v, want %v", c.provider, c.model, got, c.want)
		}
	}
	cfg := ProviderConfig{"wire_override": "anthropic"}
	SupportsImages("test-images-hook", "vision", cfg)
	if imageHookCfg["wire_override"] != "anthropic" {
		t.Errorf("hook was not handed the project config: %v", imageHookCfg)
	}
}

func TestSupportsImages_OperatorOverride(t *testing.T) {
	registerImageProviders(t)
	cases := []struct {
		provider, model, value string
		want                   bool
	}{
		{"test-images-hook", "text-only", "true", true},
		{"test-images-hook", "text-only", " TRUE ", true},
		{"test-images-nohook", "anything", "true", true}, // forces on without a hook
		{"test-images-hook", "vision", "false", false},
		{"test-images-hook", "vision", "False", false},
		{"test-images-hook", "vision", "maybe", true}, // anything else defers
		{"test-images-hook", "text-only", "", false},
		{"not-registered", "vision", "true", false}, // nothing to send it to
	}
	for _, c := range cases {
		cfg := ProviderConfig{ImageInputKey: c.value}
		if got := SupportsImages(c.provider, c.model, cfg); got != c.want {
			t.Errorf("SupportsImages(%q, %q, image_input=%q) = %v, want %v", c.provider, c.model, c.value, got, c.want)
		}
	}
}

func TestImageInputConfigFields(t *testing.T) {
	fields := ImageInputConfigFields()
	if len(fields) != 1 || fields[0].Key != ImageInputKey || fields[0].Required {
		t.Fatalf("fields = %+v, want one optional %q field", fields, ImageInputKey)
	}
	values := map[string]bool{}
	for _, o := range fields[0].Options {
		values[o.Value] = true
	}
	if !values[""] || !values["true"] || !values["false"] {
		t.Errorf("options = %+v, want auto / true / false", fields[0].Options)
	}
}

// A managed gateway's alias is not in any catalog, so what the gateway
// reports about the model behind it decides — unless the operator said
// otherwise.
func TestSupportsImagesReported(t *testing.T) {
	registerImageProviders(t)
	cases := []struct {
		name     string
		model    string
		cfg      ProviderConfig
		reported bool
		want     bool
	}{
		{"an alias the upstream says sees images", "decisionbox-ask-model", nil, true, true},
		{"an alias the upstream says nothing about", "decisionbox-ask-model", nil, false, false},
		{"the catalog still answers for a model it knows", "vision", nil, false, true},
		{"the operator's no wins over the upstream", "decisionbox-ask-model", ProviderConfig{ImageInputKey: "false"}, true, false},
		{"the operator's yes wins over the upstream", "decisionbox-ask-model", ProviderConfig{ImageInputKey: "true"}, false, true},
	}
	for _, c := range cases {
		if got := SupportsImagesReported("test-images-hook", c.model, c.cfg, c.reported); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}
