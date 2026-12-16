package vertexai

import (
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// Claude takes images on a tool result on every row (as on Bedrock), Gemini
// from version 3 on (images inside a function response), Gemini 2.5 and the
// MaaS rows not unless the catalog says so.
func TestSupportsImages_VertexAI(t *testing.T) {
	cases := []struct {
		model string
		cfg   gollm.ProviderConfig
		want  bool
	}{
		{"gemini-2.5-pro", nil, false},
		{"gemini-4-carbon", nil, true},
		{"gemini-4-neon", nil, true},
		{"gemini-4-hydrogen", nil, true},
		{"claude-sonnet-4-6", nil, true},
		{"meta/llama-3.3-70b-instruct-maas", nil, false},
		{"gemini-4-hydrogen", gollm.ProviderConfig{gollm.ImageInputKey: "false"}, false},
		{"my-deployed-model", gollm.ProviderConfig{"endpoint_id": "123"}, false},
		{"my-deployed-model", gollm.ProviderConfig{"endpoint_id": "123", gollm.ImageInputKey: "true"}, true},
	}
	for _, c := range cases {
		if got := gollm.SupportsImages(providerName, c.model, c.cfg); got != c.want {
			t.Errorf("SupportsImages(vertex-ai, %q, %v) = %v, want %v", c.model, c.cfg, got, c.want)
		}
	}
}
