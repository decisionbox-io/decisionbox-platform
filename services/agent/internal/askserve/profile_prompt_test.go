package askserve

import (
	"strings"
	"testing"
)

const profileSection = ` ABOUT THE PERSON ASKING — the quoted text below describes who you are answering. Who they are: "Leads retention.".`

func TestProfileBlockReachesBothPromptBuilders(t *testing.T) {
	// Both paths matter: a provider without native tool-calling takes the
	// JSON-text prompt, everything else takes the tools one. Personalising
	// only one of them would depend on which model a project runs.
	rt := &ProjectRuntime{}
	for _, c := range []struct {
		name string
		got  string
	}{
		{"json-text", buildSystemPrompt(rt, turnRouting{}, Config{}, false, nil, profileSection, "")},
		{"tools", buildSystemPromptForTools(rt, turnRouting{}, Config{}, false, nil, nil, profileSection, "", nil)},
	} {
		t.Run(c.name, func(t *testing.T) {
			if !strings.Contains(c.got, "Leads retention.") {
				t.Errorf("the profile did not reach the prompt:\n%s", c.got)
			}
		})
	}
}

func TestNoProfileLeavesThePromptExactlyAsItWas(t *testing.T) {
	// A community deployment, a deployment without the user-profile plugin,
	// and anyone who has not confirmed a profile all send "". None of them
	// may see a changed prompt.
	rt := &ProjectRuntime{}
	for _, c := range []struct{ name, profile string }{
		{"empty", ""},
		{"whitespace only", "   \n\t "},
	} {
		t.Run(c.name, func(t *testing.T) {
			base := buildSystemPrompt(rt, turnRouting{}, Config{}, false, nil, "", "")
			got := buildSystemPrompt(rt, turnRouting{}, Config{}, false, nil, c.profile, "")
			if got != base {
				t.Errorf("prompt changed for %q", c.profile)
			}
			baseT := buildSystemPromptForTools(rt, turnRouting{}, Config{}, false, nil, nil, "", "", nil)
			gotT := buildSystemPromptForTools(rt, turnRouting{}, Config{}, false, nil, nil, c.profile, "", nil)
			if gotT != baseT {
				t.Errorf("tools prompt changed for %q", c.profile)
			}
		})
	}
}

func TestProfileIsWrittenAfterTheSeedSection(t *testing.T) {
	// An anchored conversation leads with what it is anchored on; who is
	// asking is context after that.
	rt := &ProjectRuntime{}
	seed := &SeedContext{Type: "insight", ID: "i1", Label: "Margin fell", Text: "In the north."}
	got := buildSystemPrompt(rt, turnRouting{}, Config{}, false, seed, profileSection, "")
	si, pi := strings.Index(got, "Margin fell"), strings.Index(got, "Leads retention.")
	if si < 0 || pi < 0 {
		t.Fatalf("seed=%d profile=%d — both should be present:\n%s", si, pi, got)
	}
	if si > pi {
		t.Errorf("the profile was written before the seed section")
	}
}

func TestProfileBlockIsBoundedWhateverTheCallerSends(t *testing.T) {
	// The caller bounds what it renders, but the size of this server's
	// prompt is not a caller's to decide.
	rt := &ProjectRuntime{}
	huge := strings.Repeat("é", profileBlockCap*3)
	got := buildSystemPrompt(rt, turnRouting{}, Config{}, false, nil, huge, "")

	base := buildSystemPrompt(rt, turnRouting{}, Config{}, false, nil, "", "")
	added := len([]rune(got)) - len([]rune(base))
	if added > profileBlockCap+8 {
		t.Errorf("profile section added %d runes, cap is %d", added, profileBlockCap)
	}
	if !strings.Contains(got, "…") {
		t.Error("an over-long block should be marked as cut")
	}
	// Cut on a rune boundary, not a byte one: every language this product
	// offers is written in its own script.
	if strings.Contains(got, "�") {
		t.Error("the cut broke a character")
	}
}
