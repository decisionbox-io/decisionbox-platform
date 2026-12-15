package handler

import (
	"strings"
	"testing"
)

// thinking takes one value. Anything else would be stored and then ignored by
// the agent, so the settings would say "off" while the model kept thinking.
func TestValidateLLMConfig_Thinking(t *testing.T) {
	for _, ok := range []string{"off", "OFF", " off ", ""} {
		if msg := validateLLMConfig("litellm", map[string]string{"thinking": ok}); msg != "" {
			t.Errorf("thinking=%q rejected: %s", ok, msg)
		}
	}
	for _, bad := range []string{"on", "false", "disabled", "low"} {
		msg := validateLLMConfig("litellm", map[string]string{"thinking": bad})
		if msg == "" || !strings.Contains(msg, "llm.config.thinking") {
			t.Errorf("thinking=%q accepted (msg %q), want a llm.config.thinking error", bad, msg)
		}
	}
	// Absent is the model default.
	if msg := validateLLMConfig("litellm", map[string]string{"base_url": "http://x"}); msg != "" {
		t.Errorf("no thinking key rejected: %s", msg)
	}
}
