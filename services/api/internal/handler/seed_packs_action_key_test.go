package handler

import (
	"strings"
	"testing"
)

// TestSeedPacks_NeverAskForAnOldKey: the exploration action's free-text key
// is "purpose". Claude Opus 5.5 refuses (stop_reason "refusal", no content) a
// conversation whose prompt asks for a JSON field named "thinking", and
// refuses a per-step "rationale" at random (category reasoning_extraction),
// so no built-in pack may teach either key.
func TestSeedPacks_NeverAskForAnOldKey(t *testing.T) {
	entries, err := seedFS.ReadDir("seed")
	if err != nil {
		t.Fatalf("listing seed packs: %v", err)
	}
	if len(entries) == 0 {
		t.Fatal("no seed packs embedded")
	}
	for _, e := range entries {
		data, err := seedFS.ReadFile("seed/" + e.Name())
		if err != nil {
			t.Fatalf("reading %s: %v", e.Name(), err)
		}
		// Inside the JSON file the prompt's quotes are escaped.
		for _, key := range []string{`\"thinking\":`, `\"rationale\":`} {
			if strings.Contains(string(data), key) {
				t.Errorf("%s teaches the %s action key; use \"purpose\"", e.Name(), key)
			}
		}
	}
}
