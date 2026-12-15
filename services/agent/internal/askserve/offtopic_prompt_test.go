package askserve

import (
	"strings"
	"testing"
)

// Both prompt shapes tell the model to decline a request that is not about
// the project. The grounding gate cannot: any successful evidence call
// unlocks an answer, and Qwen 3.8 27B wrote the requested poem after one
// search_tables call in 2 of 2 runs.
func TestBothPromptShapesDeclineOffTopicRequests(t *testing.T) {
	rt := &ProjectRuntime{}
	for name, prompt := range map[string]string{
		"json-text": buildSystemPrompt(rt, turnRouting{}, Config{}, false, nil, "", ""),
		"tools":     buildSystemPromptForTools(rt, turnRouting{}, Config{}, false, nil, nil, "", "", nil),
	} {
		if !strings.Contains(prompt, offTopicRule) {
			t.Errorf("%s prompt has no off-topic rule", name)
		}
		if !strings.Contains(offTopicRule, "even if a tool call you made succeeded") {
			t.Errorf("the rule must say a successful tool call does not make an off-topic request answerable")
		}
	}
}
