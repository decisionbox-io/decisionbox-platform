package llm

import "testing"

func TestIsQwenModel(t *testing.T) {
	for _, m := range []string{"qwen3.5", "Qwen/Qwen3.8-27B", "qwen.qwen3-32b-v1:0", "deepinfra/Qwen/Qwen3.8-Max", "qwen2.5:32b"} {
		if !IsQwenModel(m) {
			t.Errorf("IsQwenModel(%q) = false, want true", m)
		}
	}
	for _, m := range []string{"gpt-4o", "claude-opus-4-8", "deepseek-r1", ""} {
		if IsQwenModel(m) {
			t.Errorf("IsQwenModel(%q) = true, want false", m)
		}
	}
}

func TestFloorInputWindow(t *testing.T) {
	cases := []struct {
		name, provider, model string
		in, want              int
	}{
		{"gateway qwen below floor is raised", "litellm", "qwen3.5-27b", 32768, QwenMinInputWindow},
		{"qwen above floor is kept", "litellm", "deepinfra/Qwen/Qwen3.8-27B", 262144, 262144},
		{"bedrock qwen 128000 is raised", "bedrock", "qwen.qwen3-32b-v1:0", 128000, QwenMinInputWindow},
		{"ollama is exempt: num_ctx is the server's real allocation", "ollama", "qwen3", 32768, 32768},
		{"non-qwen model is untouched", "litellm", "gpt-4o", 32768, 32768},
		{"unknown window stays unknown", "litellm", "qwen3", 0, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := FloorInputWindow(c.provider, c.model, c.in); got != c.want {
				t.Fatalf("FloorInputWindow(%q, %q, %d) = %d, want %d", c.provider, c.model, c.in, got, c.want)
			}
		})
	}
}

func TestThinksByDefault(t *testing.T) {
	thinks := []string{"qwen3", "qwen3.5-27b", "Qwen/Qwen3.8-27B", "deepinfra/Qwen/Qwen3.8-Max", "qwen.qwen3-32b-v1:0", "qwen3.5-27b-thinking"}
	for _, m := range thinks {
		if !ThinksByDefault(m) {
			t.Errorf("ThinksByDefault(%q) = false, want true", m)
		}
	}
	direct := []string{"Qwen/Qwen3-235B-A22B-Instruct-2507", "qwen.qwen3-coder-30b-a3b-v1:0", "qwen2.5:72b", "gpt-4o", "claude-sonnet-4-5", ""}
	for _, m := range direct {
		if ThinksByDefault(m) {
			t.Errorf("ThinksByDefault(%q) = true, want false", m)
		}
	}
}

// A provider that never registered still gets the family floor: the package
// default is what it falls back to, and a Qwen model is never budgeted below
// the floor whatever that default becomes.
func TestUnregisteredProviderWindowHonoursTheFamilyFloor(t *testing.T) {
	const provider = "no-such-provider-for-floor-test"
	if got := GetMaxInputTokens(provider, "qwen3-8b"); got < QwenMinInputWindow {
		t.Errorf("GetMaxInputTokens(unregistered, qwen) = %d, want >= %d", got, QwenMinInputWindow)
	}
	if got := GetEffectiveInputWindow(provider, "qwen3-8b", nil); got < QwenMinInputWindow {
		t.Errorf("GetEffectiveInputWindow(unregistered, qwen) = %d, want >= %d", got, QwenMinInputWindow)
	}
	if got := GetMaxInputTokens(provider, "gpt-4o"); got != DefaultMaxInputTokens {
		t.Errorf("GetMaxInputTokens(unregistered, non-qwen) = %d, want the package default %d", got, DefaultMaxInputTokens)
	}
	if got := GetEffectiveInputWindow(provider, "gpt-4o", nil); got != DefaultMaxInputTokens {
		t.Errorf("GetEffectiveInputWindow(unregistered, non-qwen) = %d, want the package default %d", got, DefaultMaxInputTokens)
	}
}
